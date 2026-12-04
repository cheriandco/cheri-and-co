/** Row Level Security and organisation isolation, run against a real (in-process) Postgres. The Supabase pieces the
 *  migration relies on (auth.users, auth.uid(), the three API roles) are stubbed; the policies themselves are the real
 *  migration file. This proves the SQL, not the hosted project: nothing here talks to Supabase. */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "bbbbbbbb-0000-0000-0000-000000000002";
const U = {
  ownerA: "11111111-0000-0000-0000-000000000001",
  staffA: "11111111-0000-0000-0000-000000000002",
  viewerA: "11111111-0000-0000-0000-000000000003",
  approverA: "11111111-0000-0000-0000-000000000004",
  ownerB: "22222222-0000-0000-0000-000000000001",
  loner: "33333333-0000-0000-0000-000000000001",
};

const stub = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, raw_user_meta_data jsonb);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
`;

let db: PGlite;

/** Run statements as a signed-in user (or anon when sub is null). Resets afterwards. */
async function as<T>(sub: string | null, fn: () => Promise<T>): Promise<T> {
  await db.exec(`select set_config('request.jwt.sub', '${sub ?? ""}', false); set role ${sub ? "authenticated" : "anon"};`);
  try { return await fn(); } finally { await db.exec("reset role; select set_config('request.jwt.sub', '', false);"); }
}
const rows = async (sql: string) => (await db.query<Record<string, unknown>>(sql)).rows;
const fails = async (sql: string) => { try { await db.query(sql); return null; } catch (e) { return (e as Error).message; } };

beforeAll(async () => {
  db = new PGlite();
  await db.exec(stub);
  await db.exec(readFileSync("supabase/migrations/20261101000000_foundation.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/20261104000000_security_hardening.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/20261113000000_product_description_image.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/20261114000000_b2c_enquiries.sql", "utf8"));
  const users = Object.values(U).map((id) => `('${id}', '{}')`).join(",");
  await db.exec(`
    insert into auth.users (id, raw_user_meta_data) values ${users};
    insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B');
    insert into public.memberships (org_id, user_id, role) values
      ('${ORG_A}', '${U.ownerA}', 'owner'), ('${ORG_A}', '${U.staffA}', 'staff'),
      ('${ORG_A}', '${U.viewerA}', 'viewer'), ('${ORG_A}', '${U.approverA}', 'approver'),
      ('${ORG_B}', '${U.ownerB}', 'owner');
    insert into public.customers (org_id, name) values ('${ORG_A}', 'A customer'), ('${ORG_B}', 'B customer');
    insert into public.approvals (id, org_id, title, type, generated_by, preview) values
      ('aaaaaaaa-1111-0000-0000-000000000001', '${ORG_A}', 'A approval', 'Content', 'content', 'text'),
      ('bbbbbbbb-1111-0000-0000-000000000001', '${ORG_B}', 'B approval', 'Content', 'content', 'text');
  `);
});
afterAll(async () => { await db.close(); });

describe("every table is protected", () => {
  it("has RLS enabled on all public tables", async () => {
    const off = await rows("select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity");
    expect(off).toEqual([]);
  });
  it("gives signed-out visitors no access at all", async () => {
    for (const t of ["organizations", "profiles", "memberships", "customers", "products", "retailers", "leads", "orders", "tasks", "approvals", "content_items", "agent_activity", "audit_log"]) {
      const err = await as(null, () => fails(`select * from public.${t}`));
      expect(err, t).toMatch(/permission denied/);
    }
  });
});

describe("organisation isolation", () => {
  it("members see only their own organisation's rows", async () => {
    expect((await as(U.ownerA, () => rows("select name from public.customers"))).map((r) => r.name)).toEqual(["A customer"]);
    expect((await as(U.ownerB, () => rows("select name from public.customers"))).map((r) => r.name)).toEqual(["B customer"]);
    expect((await as(U.ownerA, () => rows("select id from public.organizations"))).length).toBe(1);
  });
  it("a user with no membership sees nothing", async () => {
    expect(await as(U.loner, () => rows("select * from public.customers"))).toEqual([]);
    expect(await as(U.loner, () => rows("select * from public.approvals"))).toEqual([]);
  });
  it("cannot insert into, or move a row to, another organisation", async () => {
    const ins = await as(U.ownerA, () => fails(`insert into public.customers (org_id, name) values ('${ORG_B}', 'planted')`));
    expect(ins).toMatch(/row-level security/);
    const mv = await as(U.ownerA, () => fails(`update public.customers set org_id = '${ORG_B}' where name = 'A customer'`));
    expect(mv).toMatch(/row-level security/);
  });
  it("cannot touch another organisation's rows (updates and deletes match nothing)", async () => {
    await as(U.ownerA, () => db.query(`update public.customers set name = 'hacked' where org_id = '${ORG_B}'`));
    await as(U.ownerA, () => db.query(`delete from public.customers where org_id = '${ORG_B}'`));
    expect((await rows(`select name from public.customers where org_id = '${ORG_B}'`)).map((r) => r.name)).toEqual(["B customer"]);
  });
  it("a composite foreign key stops a lead pointing at another tenant's retailer", async () => {
    await db.exec(`insert into public.retailers (id, org_id, business) values ('cccccccc-0000-0000-0000-000000000001', '${ORG_B}', 'B retailer')`);
    const err = await fails(`insert into public.leads (org_id, retailer_id) values ('${ORG_A}', 'cccccccc-0000-0000-0000-000000000001')`);
    expect(err).toMatch(/foreign key/);
  });
});

describe("roles", () => {
  it("viewers read but cannot write", async () => {
    expect((await as(U.viewerA, () => rows("select * from public.customers"))).length).toBe(1);
    expect(await as(U.viewerA, () => fails(`insert into public.customers (org_id, name) values ('${ORG_A}', 'x')`))).toMatch(/row-level security/);
  });
  it("staff can write, but not delete", async () => {
    await as(U.staffA, () => db.query(`insert into public.tasks (org_id, title) values ('${ORG_A}', 'Follow up')`));
    await as(U.staffA, () => db.query("delete from public.tasks"));
    expect((await rows("select 1 from public.tasks")).length).toBe(1);
    await as(U.ownerA, () => db.query("delete from public.tasks"));
    expect((await rows("select 1 from public.tasks")).length).toBe(0);
  });
  it("nobody can write memberships from the API, so nobody can grant themselves a role", async () => {
    for (const u of [U.ownerA, U.staffA, U.loner]) {
      expect(await as(u, () => fails(`insert into public.memberships (org_id, user_id, role) values ('${ORG_A}', '${u}', 'owner')`))).toMatch(/permission denied/);
      expect(await as(u, () => fails(`update public.memberships set role = 'owner' where user_id = '${u}'`))).toMatch(/permission denied/);
    }
  });
  it("profiles: you see yourself and people in your organisation, never strangers", async () => {
    const seen = (await as(U.staffA, () => rows("select id from public.profiles"))).map((r) => r.id);
    expect(seen).toContain(U.staffA);
    expect(seen).toContain(U.ownerA);
    expect(seen).not.toContain(U.ownerB);
    expect(seen).not.toContain(U.loner);
  });
});

describe("approvals and audit", () => {
  const A = "aaaaaaaa-1111-0000-0000-000000000001";
  const B = "bbbbbbbb-1111-0000-0000-000000000001";
  it("approvals cannot be updated or deleted directly", async () => {
    expect(await as(U.ownerA, () => fails(`update public.approvals set status = 'approved' where id = '${A}'`))).toMatch(/permission denied/);
    expect(await as(U.ownerA, () => fails(`delete from public.approvals where id = '${A}'`))).toMatch(/permission denied/);
  });
  it("new approvals must start as pending", async () => {
    expect(await as(U.staffA, () => fails(`insert into public.approvals (org_id, title, type, generated_by, preview, status) values ('${ORG_A}', 't', 'Content', 'b2c', 'p', 'approved')`))).toMatch(/row-level security/);
  });
  it("staff and viewers cannot decide; approvers can, and it writes an audit row with the real actor", async () => {
    expect(await as(U.staffA, () => fails(`select public.decide_approval('${A}', 'approve')`))).toMatch(/not authorized/);
    expect(await as(U.viewerA, () => fails(`select public.decide_approval('${A}', 'approve')`))).toMatch(/not authorized/);
    const r = await as(U.approverA, () => rows(`select status from public.decide_approval('${A}', 'approve', 'ok')`));
    expect(r[0].status).toBe("approved");
    const audit = await rows("select actor_id, action from public.audit_log");
    expect(audit).toEqual([{ actor_id: U.approverA, action: "approve" }]);
  });
  it("cannot decide twice", async () => {
    expect(await as(U.ownerA, () => fails(`select public.decide_approval('${A}', 'reject')`))).toMatch(/already decided/);
  });
  it("another organisation's approval looks like it does not exist", async () => {
    expect(await as(U.ownerA, () => fails(`select public.decide_approval('${B}', 'approve')`))).toMatch(/not found/);
    expect(await as(U.loner, () => fails(`select public.decide_approval('${B}', 'approve')`))).toMatch(/not found/);
    expect(await as(null, () => fails(`select public.decide_approval('${B}', 'approve')`))).toMatch(/permission denied/);
  });
  it("audit history is append-only, even for the service role", async () => {
    expect(await as(U.ownerA, () => fails("delete from public.audit_log"))).toMatch(/permission denied/);
    expect(await fails("update public.audit_log set note = 'x'")).toMatch(/append-only/);
    expect(await fails("delete from public.audit_log")).toMatch(/append-only/);
  });
  it("agent activity can only be recorded as yourself", async () => {
    expect(await as(U.staffA, () => fails(`insert into public.agent_activity (org_id, action, actor_id) values ('${ORG_A}', 'x', '${U.ownerA}')`))).toMatch(/row-level security/);
    await as(U.staffA, () => db.query(`insert into public.agent_activity (org_id, action, actor_id) values ('${ORG_A}', 'x', '${U.staffA}')`));
    expect(await fails("delete from public.agent_activity")).toMatch(/append-only/);
  });
});

describe("new users", () => {
  it("get a profile automatically and no organisation", async () => {
    await db.exec("insert into auth.users (id, raw_user_meta_data) values ('44444444-0000-0000-0000-000000000001', '{\"full_name\": \"New Person\"}')");
    expect((await rows("select display_name from public.profiles where id = '44444444-0000-0000-0000-000000000001'"))[0].display_name).toBe("New Person");
    expect(await rows("select * from public.memberships where user_id = '44444444-0000-0000-0000-000000000001'")).toEqual([]);
  });
});

describe("products and content items (real SQL in PGlite, not the hosted project)", () => {
  const PA = "cccccccc-1111-0000-0000-000000000001";
  const PB = "cccccccc-1111-0000-0000-000000000002";
  const CA = "dddddddd-1111-0000-0000-000000000001";
  const APP_A = "eeeeeeee-1111-0000-0000-000000000001";
  const APP_B = "bbbbbbbb-1111-0000-0000-000000000001";
  beforeAll(async () => {
    await db.exec(`
      insert into public.products (id, org_id, sku, name, price, stock) values
        ('${PA}', '${ORG_A}', 'SKU-1', 'A product', 100, 5), ('${PB}', '${ORG_B}', 'SKU-1', 'B product', 200, 7);
      insert into public.approvals (id, org_id, title, type, generated_by, preview) values ('${APP_A}', '${ORG_A}', 'Post', 'Content', 'content', 'text');
      insert into public.content_items (id, org_id, platform, title) values ('${CA}', '${ORG_A}', 'Instagram', 'A post');
    `);
  });

  it("members read only their own organisation's products and content", async () => {
    expect((await as(U.staffA, () => rows("select name from public.products"))).map((r) => r.name)).toEqual(["A product"]);
    expect((await as(U.ownerB, () => rows("select name from public.products"))).map((r) => r.name)).toEqual(["B product"]);
    expect((await as(U.ownerB, () => rows("select title from public.content_items"))).length).toBe(0);
  });
  it("writers can create and edit; a viewer cannot", async () => {
    await as(U.staffA, () => db.query(`insert into public.products (org_id, sku, name) values ('${ORG_A}', 'SKU-2', 'Second')`));
    await as(U.staffA, () => db.query(`update public.products set name = 'Renamed' where id = '${PA}'`));
    expect((await rows(`select name from public.products where id = '${PA}'`))[0].name).toBe("Renamed");
    expect(await as(U.viewerA, () => fails(`insert into public.products (org_id, sku, name) values ('${ORG_A}', 'SKU-3', 'x')`))).toMatch(/row-level security/);
    await as(U.viewerA, () => db.query(`update public.products set name = 'Hacked' where id = '${PA}'`));
    expect((await rows(`select name from public.products where id = '${PA}'`))[0].name).toBe("Renamed");
    expect(await as(U.viewerA, () => fails(`insert into public.content_items (org_id, platform, title) values ('${ORG_A}', 'Instagram', 'x')`))).toMatch(/row-level security/);
  });
  it("cannot write into, or edit, another organisation's catalogue", async () => {
    expect(await as(U.ownerA, () => fails(`insert into public.products (org_id, sku, name) values ('${ORG_B}', 'SKU-9', 'x')`))).toMatch(/row-level security/);
    await as(U.ownerA, () => db.query(`update public.products set name = 'Hijacked' where id = '${PB}'`));
    expect((await rows(`select name from public.products where id = '${PB}'`))[0].name).toBe("B product");
    expect(await as(U.ownerA, () => fails(`update public.products set org_id = '${ORG_B}' where id = '${PA}'`))).toMatch(/row-level security/);
  });
  it("SKUs are unique inside an organisation but may repeat across organisations", async () => {
    expect(await as(U.staffA, () => fails(`insert into public.products (org_id, sku, name) values ('${ORG_A}', 'SKU-1', 'dup')`))).toMatch(/duplicate key/);
  });
  it("the table's own checks reject bad values", async () => {
    for (const bad of ["price = -1", "stock = -1", "status = 'sold'", "name = ''"]) {
      expect(await as(U.staffA, () => fails(`update public.products set ${bad} where id = '${PA}'`)), bad).toMatch(/check constraint/);
    }
    for (const bad of [`platform = 'TikTok'`, `status = 'live'`, `caption = '${"x".repeat(2201)}'`]) {
      expect(await as(U.staffA, () => fails(`update public.content_items set ${bad} where id = '${CA}'`)), bad).toMatch(/check constraint|change only through/); // 'live' is now stopped by the hardening guard before the check
    }
  });
  it("description and image_url: writers can set them, shape checks reject bad values, other organisations and viewers stay blocked", async () => {
    await as(U.staffA, () => db.query(`update public.products set description = 'Fine chain', image_url = 'https://img.example.com/a.jpg' where id = '${PA}'`));
    expect((await rows(`select description, image_url from public.products where id = '${PA}'`))[0]).toEqual({ description: "Fine chain", image_url: "https://img.example.com/a.jpg" });
    for (const bad of ["image_url = 'http://img.example.com/a.jpg'", "image_url = 'javascript:alert(1)'", "image_url = 'data:image/png;base64,AAAA'", "image_url = 'https://a b.com'",
      `image_url = 'https://e.com/${"a".repeat(2050)}'`, `description = '${"x".repeat(2001)}'`]) {
      expect(await as(U.staffA, () => fails(`update public.products set ${bad} where id = '${PA}'`)), bad.slice(0, 40)).toMatch(/check constraint/);
    }
    await as(U.staffA, () => db.query(`update public.products set description = null, image_url = null where id = '${PA}'`)); // clearing is allowed
    await as(U.viewerA, () => db.query(`update public.products set description = 'Hacked' where id = '${PA}'`));
    await as(U.ownerA, () => db.query(`update public.products set description = 'Hijacked' where id = '${PB}'`));
    expect((await rows(`select description from public.products where id in ('${PA}', '${PB}')`)).map((r) => r.description)).toEqual([null, null]);
  });
  it("only owner or admin can delete products", async () => {
    await as(U.staffA, () => db.query(`delete from public.products where sku = 'SKU-2'`));
    expect((await rows("select 1 from public.products where sku = 'SKU-2'")).length).toBe(1);
    await as(U.ownerA, () => db.query(`delete from public.products where sku = 'SKU-2'`));
    expect((await rows("select 1 from public.products where sku = 'SKU-2'")).length).toBe(0);
  });
  it("a post can link only to an approval in its own organisation", async () => {
    expect(await as(U.staffA, () => fails(`update public.content_items set approval_id = '${APP_B}' where id = '${CA}'`))).toMatch(/foreign key|change only through/);
    // hardening: a post's status and approval link can no longer be set by a direct update at all (parked module; the dormant submit_content function is the only path)
    expect(await as(U.staffA, () => fails(`update public.content_items set status = 'pending_approval', approval_id = '${APP_A}' where id = '${CA}'`))).toMatch(/change only through/);
    expect((await rows(`select status from public.content_items where id = '${CA}'`))[0].status).toBe("draft");
  });
  it("approval workflow: a writer queues a pending approval; only approvers decide; the decision can be mirrored onto the post", async () => {
    expect(await as(U.staffA, () => fails(`insert into public.approvals (org_id, title, type, generated_by, preview, status) values ('${ORG_A}', 'x', 'Content', 'content', 'p', 'approved')`))).toMatch(/row-level security/);
    expect(await as(U.staffA, () => fails(`select public.decide_approval('${APP_A}', 'approve')`))).toBeTruthy();
    await as(U.approverA, () => db.query(`select public.decide_approval('${APP_A}', 'approve')`));
    // hardening: an approver can no longer mirror the decision onto a post by a direct update
    await as(U.approverA, () => fails(`update public.content_items set status = 'approved' where approval_id = '${APP_A}'`)); // refused or matches nothing; either way it does not change
    expect((await rows(`select status from public.content_items where id = '${CA}'`))[0].status).toBe("draft");
    expect((await rows(`select status from public.approvals where id = '${APP_A}'`))[0].status).toBe("approved");
  });
});

describe("B2C enquiries and messages (real SQL in PGlite, not the hosted project)", () => {
  const PA = "cccccccc-2222-0000-0000-000000000001";
  const PB = "cccccccc-2222-0000-0000-000000000002";
  const CUST_A = "dddddddd-2222-0000-0000-000000000001";
  const CUST_B = "dddddddd-2222-0000-0000-000000000002";
  const APP_A = "eeeeeeee-2222-0000-0000-000000000001";
  const APP_B = "eeeeeeee-2222-0000-0000-000000000002";
  const EA = "ffffffff-2222-0000-0000-000000000001";
  const EB = "ffffffff-2222-0000-0000-000000000002";
  const MA = "99999999-2222-0000-0000-000000000001";
  beforeAll(async () => {
    await db.exec(`
      insert into public.products (id, org_id, sku, name) values ('${PA}', '${ORG_A}', 'ENQ-1', 'Enq product A'), ('${PB}', '${ORG_B}', 'ENQ-1', 'Enq product B');
      insert into public.customers (id, org_id, name) values ('${CUST_A}', '${ORG_A}', 'Enq customer A'), ('${CUST_B}', '${ORG_B}', 'Enq customer B');
      insert into public.approvals (id, org_id, title, type, generated_by, preview) values
        ('${APP_A}', '${ORG_A}', 'Reply A', 'B2C Reply', 'b2c', 'text'), ('${APP_B}', '${ORG_B}', 'Reply B', 'B2C Reply', 'b2c', 'text');
      insert into public.enquiries (id, org_id, subject, source) values ('${EA}', '${ORG_A}', 'A enquiry', 'instagram'), ('${EB}', '${ORG_B}', 'B enquiry', 'email');
      insert into public.enquiry_messages (id, org_id, enquiry_id, direction, body) values ('${MA}', '${ORG_A}', '${EA}', 'inbound', 'Do you have hoops?');
    `);
  });
  const outbound = (col = "", val = "") => `insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status${col ? `, ${col}` : ""}) values ('${ORG_A}', '${EA}', 'outbound', 'reply', 'draft'${val ? `, ${val}` : ""})`;

  it("signed-out visitors have no access; members read only their own organisation's enquiries and messages", async () => {
    for (const t of ["enquiries", "enquiry_messages"]) expect(await as(null, () => fails(`select * from public.${t}`)), t).toMatch(/permission denied/);
    expect((await as(U.staffA, () => rows("select subject from public.enquiries"))).map((r) => r.subject)).toEqual(["A enquiry"]);
    expect((await as(U.ownerB, () => rows("select subject from public.enquiries"))).map((r) => r.subject)).toEqual(["B enquiry"]);
    expect((await as(U.viewerA, () => rows("select body from public.enquiry_messages"))).length).toBe(1);
    expect((await as(U.ownerB, () => rows("select body from public.enquiry_messages"))).length).toBe(0);
  });
  it("writers create and edit; a viewer cannot; nobody writes into another organisation", async () => {
    await as(U.staffA, () => db.query(`insert into public.enquiries (org_id, subject, customer_id, product_id) values ('${ORG_A}', 'Second', '${CUST_A}', '${PA}')`));
    expect(await as(U.viewerA, () => fails(`insert into public.enquiries (org_id, subject) values ('${ORG_A}', 'x')`))).toMatch(/row-level security/);
    expect(await as(U.viewerA, () => fails(outbound()))).toMatch(/row-level security/);
    expect(await as(U.ownerA, () => fails(`insert into public.enquiries (org_id, subject) values ('${ORG_B}', 'x')`))).toMatch(/row-level security/);
    await as(U.viewerA, () => db.query(`update public.enquiries set status = 'closed' where id = '${EA}'`));
    await as(U.ownerA, () => db.query(`update public.enquiries set status = 'closed' where id = '${EB}'`));
    expect((await rows(`select status from public.enquiries where id in ('${EA}', '${EB}') order by id`)).map((r) => r.status)).toEqual(["new", "new"]);
    expect(await as(U.ownerA, () => fails(`update public.enquiries set org_id = '${ORG_B}' where id = '${EA}'`))).toMatch(/row-level security|cannot be changed/);
  });
  it("an enquiry links only to a customer and product of its own organisation", async () => {
    expect(await as(U.staffA, () => fails(`insert into public.enquiries (org_id, subject, customer_id) values ('${ORG_A}', 'x', '${CUST_B}')`))).toMatch(/foreign key/);
    expect(await as(U.staffA, () => fails(`insert into public.enquiries (org_id, subject, product_id) values ('${ORG_A}', 'x', '${PB}')`))).toMatch(/foreign key/);
  });
  it("a message belongs to an enquiry, product and approval of its own organisation", async () => {
    expect(await as(U.staffA, () => fails(`insert into public.enquiry_messages (org_id, enquiry_id, direction, body) values ('${ORG_A}', '${EB}', 'inbound', 'x')`))).toMatch(/foreign key/);
    expect(await as(U.staffA, () => fails(outbound("product_id", `'${PB}'`)))).toMatch(/foreign key/);
    // a reply is born a draft with no approval (the guard trigger); the composite foreign key to approvals is checked in the catalogue, and its behaviour in tests/b2c-enquiry-db.test.ts
    expect(await as(U.staffA, () => fails(outbound("approval_id", `'${APP_B}'`)))).toMatch(/must start as a draft/);
    expect(await as(U.staffA, () => fails(outbound("approval_id", `'${APP_A}'`)))).toMatch(/must start as a draft/);
    expect((await rows("select 1 from pg_constraint where conrelid = 'public.enquiry_messages'::regclass and contype = 'f' and pg_get_constraintdef(oid) like '%approvals%(org_id, id)%'")).length).toBe(1);
    await as(U.staffA, () => db.query(outbound()));
    expect((await rows(`select status from public.enquiry_messages where enquiry_id = '${EA}' and direction = 'outbound'`))[0].status).toBe("draft");
  });
  it("the table checks reject bad values: source, status, empty or over-long text, an inbound draft, an outbound 'received', a bad author", async () => {
    for (const bad of ["source = 'fax'", "status = 'sent'", "subject = ''", `subject = '${"x".repeat(201)}'`]) {
      expect(await as(U.staffA, () => fails(`update public.enquiries set ${bad} where id = '${EA}'`)), bad.slice(0, 30)).toMatch(/check constraint|cannot be set directly/);
    }
    const draft = `enquiry_id = '${EA}' and direction = 'outbound'`;
    for (const bad of ["body = ''", `body = '${"x".repeat(6001)}'`, "generated_by = 'robot'"]) {
      expect(await as(U.staffA, () => fails(`update public.enquiry_messages set ${bad} where ${draft}`)), bad.slice(0, 30)).toMatch(/check constraint/);
    }
    expect(await as(U.staffA, () => fails(`update public.enquiry_messages set status = 'delivered' where ${draft}`))).toMatch(/cannot move/);
    expect(await as(U.staffA, () => fails(`update public.enquiry_messages set status = 'draft' where id = '${MA}'`))).toMatch(/customer message cannot be changed/);
    expect(await as(U.staffA, () => fails(`insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status) values ('${ORG_A}', '${EA}', 'outbound', 'x', 'received')`))).toMatch(/must start as a draft/);
    expect(await as(U.staffA, () => fails(`insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status) values ('${ORG_A}', '${EA}', 'inbound', 'x', 'draft')`))).toMatch(/check constraint/);
    await db.query(`update public.enquiry_messages set body = 'x' where ${draft}`); // a long body up to 6000 is fine; the 2000 limit belongs to what the application accepts from a customer message
    await as(U.staffA, () => db.query(`update public.enquiry_messages set body = '${"x".repeat(6000)}' where ${draft}`));
  });
  it("staff cannot delete; nobody can delete a message or an enquiry that has messages (hard deletion is unsupported); deleting a product or customer keeps the enquiry", async () => {
    await as(U.staffA, () => db.query(`delete from public.enquiries where id = '${EA}'`));
    expect((await rows(`select 1 from public.enquiries where id = '${EA}'`)).length).toBe(1);
    await as(U.ownerA, () => db.query(`delete from public.products where id = '${PA}'`));
    await as(U.ownerA, () => db.query(`delete from public.customers where id = '${CUST_A}'`));
    expect((await rows("select 1 from public.enquiries where subject = 'Second' and product_id is null and customer_id is null")).length).toBe(1);
    expect(await as(U.ownerA, () => fails(`delete from public.enquiries where id = '${EA}'`))).toMatch(/cannot be deleted/);
    expect(await as(U.ownerA, () => fails(`delete from public.enquiry_messages where enquiry_id = '${EA}'`))).toMatch(/cannot be deleted/);
    expect((await rows(`select 1 from public.enquiry_messages where enquiry_id = '${EA}'`)).length).toBeGreaterThan(0);
  });
});

describe("orders (real SQL in PGlite, not the hosted project)", () => {
  const CUST_A = "ffffffff-1111-0000-0000-000000000001";
  const CUST_B = "ffffffff-1111-0000-0000-000000000002";
  const RET_B = "ffffffff-2222-0000-0000-000000000001";
  const ORD_A = "ffffffff-3333-0000-0000-000000000001";
  const ORD_B = "ffffffff-3333-0000-0000-000000000002";
  beforeAll(async () => {
    await db.exec(`
      insert into public.customers (id, org_id, name) values ('${CUST_A}', '${ORG_A}', 'Order customer A'), ('${CUST_B}', '${ORG_B}', 'Order customer B');
      insert into public.retailers (id, org_id, business) values ('${RET_B}', '${ORG_B}', 'Retailer B');
      insert into public.orders (id, org_id, customer_id, channel, total) values ('${ORD_A}', '${ORG_A}', '${CUST_A}', 'instagram', 1500), ('${ORD_B}', '${ORG_B}', '${CUST_B}', 'amazon', 900);
    `);
  });

  it("members read only their own organisation's orders", async () => {
    expect((await as(U.viewerA, () => rows("select id from public.orders"))).map((r) => r.id)).toEqual([ORD_A]);
    expect((await as(U.ownerB, () => rows("select id from public.orders"))).map((r) => r.id)).toEqual([ORD_B]);
    expect(await as(U.loner, () => rows("select id from public.orders"))).toEqual([]);
  });
  it("a new order defaults to status new, total 0 and no line items", async () => {
    await as(U.staffA, () => db.query(`insert into public.orders (id, org_id, channel) values ('ffffffff-3333-0000-0000-000000000009', '${ORG_A}', 'other')`));
    expect((await rows("select status, total, line_items from public.orders where id = 'ffffffff-3333-0000-0000-000000000009'"))[0]).toEqual({ status: "new", total: "0.00", line_items: [] });
  });
  it("writers can create and change status; a viewer can do neither", async () => {
    await as(U.staffA, () => db.query(`update public.orders set status = 'shipped' where id = '${ORD_A}'`));
    expect((await rows(`select status from public.orders where id = '${ORD_A}'`))[0].status).toBe("shipped");
    expect(await as(U.viewerA, () => fails(`insert into public.orders (org_id, channel) values ('${ORG_A}', 'b2b')`))).toMatch(/row-level security/);
    await as(U.viewerA, () => db.query(`update public.orders set status = 'cancelled' where id = '${ORD_A}'`));
    expect((await rows(`select status from public.orders where id = '${ORD_A}'`))[0].status).toBe("shipped");
  });
  it("cannot create, edit or move orders across organisations", async () => {
    expect(await as(U.ownerA, () => fails(`insert into public.orders (org_id, channel) values ('${ORG_B}', 'b2b')`))).toMatch(/row-level security/);
    await as(U.ownerA, () => db.query(`update public.orders set status = 'returned' where id = '${ORD_B}'`));
    expect((await rows(`select status from public.orders where id = '${ORD_B}'`))[0].status).toBe("new");
    expect(await as(U.ownerA, () => fails(`update public.orders set org_id = '${ORG_B}' where id = '${ORD_A}'`))).toMatch(/row-level security/);
  });
  it("an order cannot point at another organisation's customer or retailer", async () => {
    expect(await as(U.staffA, () => fails(`insert into public.orders (org_id, channel, customer_id) values ('${ORG_A}', 'b2b', '${CUST_B}')`))).toMatch(/foreign key/);
    expect(await as(U.staffA, () => fails(`insert into public.orders (org_id, channel, retailer_id) values ('${ORG_A}', 'b2b', '${RET_B}')`))).toMatch(/foreign key/);
    expect(await as(U.staffA, () => fails(`update public.orders set customer_id = '${CUST_B}' where id = '${ORD_A}'`))).toMatch(/foreign key/);
  });
  it("the table's checks reject unknown channels and statuses and negative totals", async () => {
    for (const bad of ["channel = 'tiktok'", "status = 'lost'", "total = -1"]) {
      expect(await as(U.staffA, () => fails(`update public.orders set ${bad} where id = '${ORD_A}'`)), bad).toMatch(/check constraint/);
    }
  });
  it("only owner or admin can delete orders", async () => {
    await as(U.staffA, () => db.query("delete from public.orders where id = 'ffffffff-3333-0000-0000-000000000009'"));
    expect((await rows("select 1 from public.orders where id = 'ffffffff-3333-0000-0000-000000000009'")).length).toBe(1);
    await as(U.ownerA, () => db.query("delete from public.orders where id = 'ffffffff-3333-0000-0000-000000000009'"));
    expect((await rows("select 1 from public.orders where id = 'ffffffff-3333-0000-0000-000000000009'")).length).toBe(0);
  });
  it("deleting a customer keeps the order and clears only the customer link", async () => {
    await db.exec(`delete from public.customers where id = '${CUST_A}'`);
    expect((await rows(`select customer_id, total from public.orders where id = '${ORD_A}'`))[0]).toEqual({ customer_id: null, total: "1500.00" });
  });
});

describe("order rules in SQL (same statuses the app filters on; PGlite, not the hosted project)", () => {
  it("delivered revenue and purchase counts are scoped to the member's organisation by RLS alone", async () => {
    const A = "ffffffff-4444-0000-0000-00000000000";
    await db.exec(`
      insert into public.orders (id, org_id, channel, status, total) values
        ('${A}1', '${ORG_A}', 'b2b', 'delivered', 100.25), ('${A}2', '${ORG_A}', 'b2b', 'delivered', 50),
        ('${A}3', '${ORG_A}', 'b2b', 'paid', 999), ('${A}4', '${ORG_A}', 'b2b', 'cancelled', 999), ('${A}5', '${ORG_A}', 'b2b', 'returned', 999),
        ('${A}6', '${ORG_B}', 'b2b', 'delivered', 7777);
    `);
    const revenue = await as(U.viewerA, () => rows("select sum(total) as s, count(*) as n from public.orders where status = 'delivered' and id::text like 'ffffffff-4444%'"));
    expect(revenue[0]).toEqual({ s: "150.25", n: 2 });
    const purchases = await as(U.viewerA, () => rows("select count(*) as n from public.orders where status not in ('cancelled', 'returned') and id::text like 'ffffffff-4444%'"));
    expect(purchases[0]).toEqual({ n: 3 });
  });
});
