/** Migration 20261123000000_b2c_auto_replies, run as real SQL in PGlite on top of the earlier migrations (Supabase's auth pieces are stubbed; nothing hosted is touched).
 *  Proves: an automatic reply is stored without an approval, only through record_auto_reply(), frozen afterwards, refused for the wrong cases, and that the human
 *  approval flow, the enquiry status vocabulary, the policies and the grants are unchanged. */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "bbbbbbbb-0000-0000-0000-000000000002";
const OWNER = "11111111-0000-0000-0000-000000000001";
const STAFF = "11111111-0000-0000-0000-000000000002";
const VIEWER = "11111111-0000-0000-0000-000000000003";
const OWNER_B = "22222222-0000-0000-0000-000000000001";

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
const mig = (n: string) => readFileSync(`supabase/migrations/${n}.sql`, "utf8");
const BASE = ["20261101000000_foundation", "20261104000000_security_hardening", "20261113000000_product_description_image", "20261114000000_b2c_enquiries", "20261115000000_b2b_lead_integrity", "20261116000000_b2b_lead_tasks", "20261117000000_b2b_lead_activities", "20261119000000_b2b_won_handoff", "20261120000000_b2c_reliability", "20261121000000_customer_identity"];
const NEW = "20261123000000_b2c_auto_replies";
const lit = (v: string | null) => (v === null ? "null" : `'${v.replace(/'/g, "''")}'`);

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- rows returned by test SQL, asserted field by field
let db: PGlite;
let seq = 0;
const rows = async (sql: string): Promise<Row[]> => (await db.query<Row>(sql)).rows;

async function as<T>(sub: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`select set_config('request.jwt.sub', '${sub}', false); set role authenticated;`);
  try { return await fn(); } finally { await db.exec("reset role; select set_config('request.jwt.sub', '', false);"); }
}
const fails = (sub: string, sql: string): Promise<string | null> => as(sub, async () => { try { await db.query(sql); return null; } catch (e) { return (e as Error).message; } });

async function enquiry(o: { source?: string; org?: string; sub?: string } = {}): Promise<string> {
  const r = await as(o.sub ?? STAFF, () => db.query<Row>(`select public.create_b2c_enquiry('${o.org ?? ORG_A}', '${o.source ?? "instagram"}', null, null, 'subject', ${lit(`Do you have pearl hoops? ${++seq}`)}, ${lit(JSON.stringify({ name: `Cust ${seq}`, instagram: `@c${seq}.test` }))}::jsonb) as r`));
  return r.rows[0].r.id as string;
}
const record = (sub: string, e: string, over: { body?: string; basis?: string; delivery?: string; version?: string; org?: string } = {}) =>
  `select * from public.record_auto_reply('${over.org ?? ORG_A}', '${e}', ${lit(over.body ?? "Thank you for your message. We have pearl hoops.")}, '${over.basis ?? "catalogue"}', '${over.delivery ?? "simulated"}', '${over.version ?? "auto-reply-2026-12-a"}', null)`;
/** The application's server-side path: the service role (RLS does not apply to it, so the function's own checks are what is under test). */
async function svc<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec("select set_config('request.jwt.sub', '', false); set role service_role;");
  try { return await fn(); } finally { await db.exec("reset role"); }
}
const svcFails = (sql: string): Promise<string | null> => svc(async () => { try { await db.query(sql); return null; } catch (e) { return (e as Error).message; } });
const snapshot = async () => ({
  policies: await rows("select tablename, policyname, cmd, qual, with_check from pg_policies where schemaname = 'public' order by 1, 2"),
  grants: await rows("select table_name, grantee, privilege_type from information_schema.role_table_grants where table_schema = 'public' and grantee in ('anon','authenticated') order by 1, 2, 3"),
  tables: await rows("select table_name from information_schema.tables where table_schema = 'public' order by 1"),
});

let before: Awaited<ReturnType<typeof snapshot>>;
let after: Awaited<ReturnType<typeof snapshot>>;
let directInsertBefore: string | null;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(stub);
  for (const m of BASE) await db.exec(mig(m));
  await db.exec(`
    insert into auth.users (id, raw_user_meta_data) values ('${OWNER}','{}'),('${STAFF}','{}'),('${VIEWER}','{}'),('${OWNER_B}','{}');
    insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B');
    insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER}','owner'),('${ORG_A}','${STAFF}','staff'),('${ORG_A}','${VIEWER}','viewer'),('${ORG_B}','${OWNER_B}','owner');`);
  before = await snapshot();
  const e = await enquiry();
  directInsertBefore = await fails(STAFF, `insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by) values ('${ORG_A}', '${e}', 'outbound', 'hi', 'auto_replied', 'template')`);
  await db.exec(mig(NEW));
  after = await snapshot();
}, 90000);
afterAll(async () => { await db.close(); });

describe("recording an automatic reply", () => {
  it("shows the problem first: before the migration there was no way to store one", () => {
    expect(directInsertBefore).toMatch(/must start as a draft/);
  });

  it("stores the reply with its basis, simulated delivery and policy version, with NO approval, and the enquiry becomes 'replied'", async () => {
    const e = await enquiry();
    const approvalsBefore = (await rows(`select count(*)::int n from public.approvals where org_id = '${ORG_A}'`))[0].n;
    const m = (await svc(() => db.query<Row>(record("svc", e)))).rows[0];
    expect(m).toMatchObject({ direction: "outbound", status: "auto_replied", approval_id: null, auto_basis: "catalogue", delivery: "simulated", auto_policy_version: "auto-reply-2026-12-a", generated_by: "template", enquiry_id: e, org_id: ORG_A });
    expect((await rows(`select status from public.enquiries where id = '${e}'`))[0].status).toBe("replied");
    expect((await rows(`select count(*)::int n from public.approvals where org_id = '${ORG_A}'`))[0].n).toBe(approvalsBefore);
    expect((await rows(`select count(*)::int n from public.tasks where org_id = '${ORG_A}'`))[0].n).toBe(0);
  });

  it("an FAQ-based reply is stored the same way", async () => {
    const e = await enquiry();
    const m = (await svc(() => db.query<Row>(record("svc", e, { basis: "faq" })))).rows[0];
    expect(m).toMatchObject({ auto_basis: "faq", approval_id: null });
  });

  it("the conversation shows the customer's message then the automatic reply, oldest first", async () => {
    const e = await enquiry();
    await svc(() => db.query(record("svc", e)));
    const msgs = await as(STAFF, () => db.query<Row>(`select direction, status from public.enquiry_messages where enquiry_id = '${e}' order by created_at, id`));
    expect(msgs.rows.map((r) => `${r.direction}:${r.status}`)).toEqual(["inbound:received", "outbound:auto_replied"]);
  });
});

describe("only record_auto_reply() can create one, and it is frozen afterwards", () => {
  it("a direct insert is refused, with or without an approval", async () => {
    const e = await enquiry();
    expect(await fails(STAFF, `insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by, auto_basis, delivery, auto_policy_version) values ('${ORG_A}', '${e}', 'outbound', 'hi', 'auto_replied', 'template', 'faq', 'simulated', 'v')`)).toMatch(/must start as a draft/);
    expect(await fails(OWNER, `insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by, auto_basis, delivery, auto_policy_version) values ('${ORG_A}', '${e}', 'outbound', 'hi', 'auto_replied', 'template', 'faq', 'simulated', 'v')`)).toMatch(/must start as a draft/);
  });
  it("a draft cannot be turned into an automatic reply, and an automatic reply cannot be edited, re-pointed, approved, deleted or made to look delivered", async () => {
    const e = await enquiry();
    const m = (await svc(() => db.query<Row>(record("svc", e)))).rows[0].id as string;
    expect(await fails(STAFF, `update public.enquiry_messages set body = 'changed' where id = '${m}'`)).toMatch(/cannot be changed/);
    expect(await fails(STAFF, `update public.enquiry_messages set delivery = 'delivered' where id = '${m}'`)).toMatch(/cannot be changed/);
    expect(await fails(STAFF, `update public.enquiry_messages set auto_basis = 'faq' where id = '${m}'`)).toMatch(/cannot be changed/);
    expect(await fails(STAFF, `update public.enquiry_messages set status = 'sent_manually' where id = '${m}'`)).toMatch(/cannot move/);
    expect(await fails(STAFF, `update public.enquiry_messages set status = 'draft' where id = '${m}'`)).toMatch(/cannot move/);
    expect(await fails(OWNER, `delete from public.enquiry_messages where id = '${m}'`)).toMatch(/cannot be deleted/);
    const e2 = await enquiry();
    const d = (await as(STAFF, () => db.query<Row>(`insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by) values ('${ORG_A}', '${e2}', 'outbound', 'draft text', 'draft', 'human') returning id`))).rows[0].id;
    expect(await fails(STAFF, `update public.enquiry_messages set status = 'auto_replied', auto_basis = 'faq', delivery = 'simulated', auto_policy_version = 'v' where id = '${d}'`)).toMatch(/cannot move|cannot be changed/);
  });
  it("the table constraints keep the columns and the status consistent", async () => {
    const e = await enquiry();
    const base = `insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by`;
    // as the table owner (bypasses the guard's gate by setting the flag), so the CHECK constraints themselves are what refuse these
    const owner = async (cols: string, vals: string) => { try { await db.exec(`select set_config('cheri.auto_reply', 'on', false); ${base}, ${cols}) values ('${ORG_A}', '${e}', 'outbound', 'x', ${vals})`); return null; } catch (e2) { return (e2 as Error).message; } finally { await db.exec("select set_config('cheri.auto_reply', '', false)"); } };
    expect(await owner("auto_basis", "'auto_replied', 'template', 'faq'")).toMatch(/auto_shape/);
    expect(await owner("auto_basis, delivery, auto_policy_version", "'draft', 'human', 'faq', 'simulated', 'v'")).toMatch(/auto_columns_only_when_auto|auto_shape/);
    expect(await owner("auto_basis, delivery, auto_policy_version", "'auto_replied', 'template', 'sms', 'simulated', 'v'")).toMatch(/auto_basis_check/);
    expect(await owner("auto_basis, delivery, auto_policy_version", "'auto_replied', 'template', 'faq', 'carrier_pigeon', 'v'")).toMatch(/delivery_check/);
  });
});

describe("what record_auto_reply() refuses", () => {
  it("live delivery: only 'simulated' can be recorded until a validated integration exists", async () => {
    const e = await enquiry();
    expect(await svcFails(record("svc", e, { delivery: "delivered" }))).toMatch(/live delivery is not connected/);
  });
  it("an enquiry from another channel, a closed enquiry, and an enquiry that already has a reply (automatic, draft or sent)", async () => {
    expect(await svcFails(record("svc", await enquiry({ source: "whatsapp" })))).toMatch(/only recorded for Instagram/);
    const closed = await enquiry();
    await as(STAFF, () => db.query(`update public.enquiries set status = 'closed' where id = '${closed}'`));
    expect(await svcFails(record("svc", closed))).toMatch(/closed/);
    const twice = await enquiry();
    await svc(() => db.query(record("svc", twice)));
    expect(await svcFails(record("svc", twice))).toMatch(/already has a reply/);
    const human = await enquiry();
    await as(STAFF, () => db.query(`insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by) values ('${ORG_A}', '${human}', 'outbound', 'a person is drafting', 'draft', 'human')`));
    expect(await svcFails(record("svc", human))).toMatch(/already has a reply/);
  });
  it("a bad basis, an empty or oversized body, and an unknown enquiry", async () => {
    const e = await enquiry();
    expect(await svcFails(record("svc", e, { basis: "guess" }))).toMatch(/auto_basis/);
    expect(await svcFails(record("svc", e, { body: "" }))).toMatch(/body/);
    expect(await svcFails(record("svc", e, { body: "x".repeat(6001) }))).toMatch(/body/);
    expect(await svcFails(record("svc", "99999999-9999-4999-8999-999999999999"))).toMatch(/not found/);
  });
  it("the server path refuses another organisation's enquiry: the wrong organisation id finds nothing (isolation is enforced inside the function)", async () => {
    const e = await enquiry();
    expect(await svcFails(record("svc", e, { org: ORG_B }))).toMatch(/not found/);
    expect((await rows(`select count(*)::int n from public.enquiry_messages where enquiry_id = '${e}' and direction = 'outbound'`))[0].n).toBe(0);
  });
});

describe("the function is server-only: a signed-in writer cannot bypass the application's policy", () => {
  it("an owner, a staff member, a viewer and another organisation's owner all get 'permission denied' when calling it directly", async () => {
    const e = await enquiry();
    for (const who of [OWNER, STAFF, VIEWER, OWNER_B]) expect(await fails(who, record(who, e)), who).toMatch(/permission denied for function record_auto_reply/);
    expect((await rows(`select count(*)::int n from public.enquiry_messages where enquiry_id = '${e}' and direction = 'outbound'`))[0].n).toBe(0);
  });
  it("anonymous callers and PUBLIC cannot execute it either", async () => {
    const e = await enquiry();
    await db.exec("set role anon");
    try { await expect(db.query(record("", e))).rejects.toThrow(/permission denied/); } finally { await db.exec("reset role"); }
    expect((await rows(`select has_function_privilege('authenticated', 'public.record_auto_reply(uuid, uuid, text, text, text, text, uuid)', 'execute') as a, has_function_privilege('anon', 'public.record_auto_reply(uuid, uuid, text, text, text, text, uuid)', 'execute') as n, has_function_privilege('service_role', 'public.record_auto_reply(uuid, uuid, text, text, text, text, uuid)', 'execute') as s`))[0]).toEqual({ a: false, n: false, s: true });
  });
  it("even with direct SQL, a signed-in writer who sets the flag themselves is refused: the guard also requires no signed-in user", async () => {
    const e = await enquiry();
    for (const who of [STAFF, OWNER]) {
      await as(who, async () => { await db.exec("select set_config('cheri.auto_reply', 'on', false)"); });
      const msg = await fails(who, `insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by, auto_basis, delivery, auto_policy_version) values ('${ORG_A}', '${e}', 'outbound', 'my own reply', 'auto_replied', 'template', 'faq', 'simulated', 'v')`);
      expect(msg, who).toMatch(/must start as a draft/);
      await db.exec("select set_config('cheri.auto_reply', '', false)");
    }
    expect((await rows(`select count(*)::int n from public.enquiry_messages where enquiry_id = '${e}' and status = 'auto_replied'`))[0].n).toBe(0);
  });
  it("the server path itself still refuses delivery other than simulated and non-Instagram enquiries", async () => {
    const e = await enquiry();
    expect(await svcFails(record("svc", e, { delivery: "delivered" }))).toMatch(/live delivery is not connected/);
    expect(await svcFails(record("svc", await enquiry({ source: "whatsapp" })))).toMatch(/only recorded for Instagram/);
  });
});

describe("everything else is unchanged", () => {
  it("a normal enquiry with no automatic reply is still 'new' (escalated enquiries keep needing a person)", async () => {
    const e = await enquiry();
    expect((await rows(`select status from public.enquiries where id = '${e}'`))[0].status).toBe("new");
  });
  it("the human flow still works end to end: draft, submit for approval, approve, record as sent manually", async () => {
    const e = await enquiry();
    const m = (await as(STAFF, () => db.query<Row>(`insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by) values ('${ORG_A}', '${e}', 'outbound', 'Reply drafted by a person', 'draft', 'human') returning id`))).rows[0].id as string;
    const a = (await as(STAFF, () => db.query<Row>(`select * from public.submit_b2c_reply('${ORG_A}', '${e}', '${m}', 'Reply drafted by a person', 'Reply', 'subject')`))).rows[0];
    expect((await rows(`select status from public.enquiries where id = '${e}'`))[0].status).toBe("awaiting_approval");
    await as(OWNER, () => db.query(`select public.decide_approval('${a.id}', 'approve', 'ok', null, null)`));
    expect((await rows(`select status from public.enquiry_messages where id = '${m}'`))[0].status).toBe("approved");
    await as(STAFF, () => db.query(`update public.enquiry_messages set status = 'sent_manually' where id = '${m}'`));
    expect((await rows(`select status from public.enquiries where id = '${e}'`))[0].status).toBe("replied");
  });
  it("the existing guards still hold: a client cannot start a reply as sent or approved, or edit a customer's message", async () => {
    const e = await enquiry();
    expect(await fails(STAFF, `insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by) values ('${ORG_A}', '${e}', 'outbound', 'x', 'sent_manually', 'human')`)).toBeTruthy();
    expect(await fails(STAFF, `update public.enquiry_messages set body = 'tampered' where enquiry_id = '${e}' and direction = 'inbound'`)).toMatch(/customer message cannot be changed/);
  });
  it("no table, policy or table grant was added, removed or changed: the same policies, the same grants, the same tables", () => {
    expect(after.policies).toEqual(before.policies);
    expect(after.grants).toEqual(before.grants);
    expect(after.tables).toEqual(before.tables);
  });
  it("the migration touches only enquiry_messages, the two private functions and the new function", () => {
    const sql = mig(NEW).split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(sql).not.toMatch(/\b(create|drop)\s+table\b|\bcreate\s+policy\b|\bdrop\s+policy\b|\bdisable\s+row\b|\bgrant\s+(select|insert|update|delete)\b/i);
    const targets = [...sql.matchAll(/alter table (\S+)/gi)].map((m) => m[1]);
    expect(targets.length).toBeGreaterThan(0);
    expect(new Set(targets)).toEqual(new Set(["public.enquiry_messages"]));
  });
  it("the historical migrations are not edited by this work", () => {
    expect(mig("20261114000000_b2c_enquiries")).toContain("check (status in ('received', 'draft', 'pending_approval', 'approved', 'rejected', 'sent_manually'))");
  });
});

describe("rollback", () => {
  it("the documented rollback removes the columns, the function and the status, and the human flow keeps working", async () => {
    const r = new PGlite();
    try {
      await r.exec(stub);
      for (const m of BASE) await r.exec(mig(m));
      await r.exec(`insert into auth.users (id, raw_user_meta_data) values ('${OWNER}','{}'); insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'); insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER}','owner');`);
      await r.exec(mig(NEW));
      const steps = mig(NEW).split("\n").filter((l) => /^--   (drop|alter) /.test(l)).map((l) => l.replace(/^--   /, ""));
      expect(steps).toHaveLength(5);
      for (const s of steps) await r.exec(s);
      // the last documented step: put back the two function definitions from 20261114 (the new guard refers to columns that no longer exist)
      const old = mig("20261114000000_b2c_enquiries");
      const block = (name: string) => { const a = old.indexOf(`create or replace function ${name}`); return old.slice(a, old.indexOf("$$;", old.indexOf("$$", a + 60) + 2) + 3); };
      await r.exec(block("private.enquiry_derived_status(p_enquiry uuid)"));
      await r.exec(block("private.guard_enquiry_message()"));
      const cols = (await r.query<{ column_name: string }>("select column_name from information_schema.columns where table_name = 'enquiry_messages' and column_name in ('auto_basis','delivery','auto_policy_version')")).rows;
      expect(cols).toEqual([]);
      expect((await r.query("select 1 from pg_proc where proname = 'record_auto_reply'")).rows).toEqual([]);
      // the human flow works again after the rollback
      await r.exec(`select set_config('request.jwt.sub', '${OWNER}', false); set role authenticated;`);
      const e = (await r.query<Row>(`select public.create_b2c_enquiry('${ORG_A}', 'instagram', null, null, 's', 'hello there', ${lit(JSON.stringify({ name: "R", instagram: "@r.test" }))}::jsonb) as r`)).rows[0].r.id;
      await r.exec(`insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by) values ('${ORG_A}', '${e}', 'outbound', 'draft', 'draft', 'human')`);
      await r.exec(`update public.enquiry_messages set body = 'edited draft' where enquiry_id = '${e}' and direction = 'outbound'`);
      await expect(r.exec(`insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by) values ('${ORG_A}', '${e}', 'outbound', 'x', 'auto_replied', 'human')`)).rejects.toThrow();
      await r.exec("reset role");
    } finally { await r.close(); }
  }, 90000);
});
