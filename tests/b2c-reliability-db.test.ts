/** B2C reliability migration (20261120000000), run as real SQL in an in-process Postgres (PGlite; Supabase's auth pieces are stubbed, nothing hosted is touched).
 *
 *  DB-BACKED, single connection: this proves the matching rules, the rollback, the permissions and the constraints. It does NOT prove behaviour under truly
 *  simultaneous connections (PGlite serialises everything); that is tests/b2c-enquiry-concurrency.test.ts, which needs a real PostgreSQL (CHERI_PG_MODULES). */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "bbbbbbbb-0000-0000-0000-000000000002";
const OWNER = "11111111-0000-0000-0000-000000000001";
const STAFF = "11111111-0000-0000-0000-000000000002";
const VIEWER = "11111111-0000-0000-0000-000000000003";
const OWNER_B = "22222222-0000-0000-0000-000000000001";
const NOBODY = "99999999-0000-0000-0000-000000000009";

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
const lit = (v: string | null) => (v === null ? "null" : `'${v.replace(/'/g, "''")}'`);

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- rows returned by test SQL, asserted field by field
let db: PGlite;
let n = 0;
const uid = () => `${String(1).padStart(8, "0")}-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const rows = async (sql: string): Promise<Row[]> => (await db.query<Row>(sql)).rows;

async function as<T>(sub: string | null, fn: () => Promise<T>): Promise<T> {
  await db.exec(`select set_config('request.jwt.sub', '${sub ?? ""}', false); set role authenticated;`);
  try { return await fn(); } finally { await db.exec("reset role; select set_config('request.jwt.sub', '', false);"); }
}
const fails = async (sub: string | null, sql: string): Promise<string | null> => as(sub, async () => { try { await db.query(sql); return null; } catch (e) { return (e as Error).message; } });

let seq = 0;
async function create(customer: Record<string, string | null> | null, o: { sub?: string | null; org?: string; msg?: string; source?: string; customerId?: string | null; product?: string | null } = {}): Promise<Row> {
  const msg = o.msg ?? `Message ${++seq} about hoops`;
  const r = await as(o.sub === undefined ? STAFF : o.sub, () => db.query<Row>(
    `select public.create_b2c_enquiry('${o.org ?? ORG_A}', '${o.source ?? "instagram"}', ${lit(o.customerId ?? null)}, ${lit(o.product ?? null)}, 'subject', ${lit(msg)}, ${customer ? `${lit(JSON.stringify(customer))}::jsonb` : "null"}) as r`));
  return r.rows[0].r;
}
const customers = (org = ORG_A) => rows(`select * from public.customers where org_id = '${org}' order by created_at, id`);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(stub);
  for (const m of ["20261101000000_foundation", "20261104000000_security_hardening", "20261113000000_product_description_image", "20261114000000_b2c_enquiries", "20261115000000_b2b_lead_integrity", "20261116000000_b2b_lead_tasks", "20261117000000_b2b_lead_activities", "20261119000000_b2b_won_handoff", "20261120000000_b2c_reliability", "20261121000000_customer_identity"]) await db.exec(mig(m));
  await db.exec(`
    insert into auth.users (id, raw_user_meta_data) values ('${OWNER}','{}'),('${STAFF}','{}'),('${VIEWER}','{}'),('${OWNER_B}','{}'),('${NOBODY}','{}');
    insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B');
    insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER}','owner'),('${ORG_A}','${STAFF}','staff'),('${ORG_A}','${VIEWER}','viewer'),('${ORG_B}','${OWNER_B}','owner');`);
}, 60000);
afterAll(async () => { await db.close(); });

describe("customer find-or-create inside create_b2c_enquiry (DB-backed)", () => {
  it("creates the customer and the enquiry together, storing what was typed (trimmed), and links them", async () => {
    const r = await create({ name: "  Asha Rao ", email: " Asha@Example.COM ", phone: "+91 98765-43210", instagram: "@Asha.Rao", city: "Pune" });
    expect(r).toMatchObject({ duplicate: false, customer_created: true, customer_ambiguous: false });
    const c = (await customers()).find((x) => x.id === r.customer_id)!;
    expect(c).toMatchObject({ name: "Asha Rao", email: "Asha@Example.COM", instagram: "@Asha.Rao", phone: "+91 98765-43210", city: "Pune", org_id: ORG_A });
    expect((await rows(`select customer_id from public.enquiries where id = '${r.id}'`))[0].customer_id).toBe(r.customer_id);
  });

  it("reuses the customer when the email matches in any letter case, and never creates a second", async () => {
    const before = (await customers()).length;
    const r = await create({ name: "Somebody Else", email: "ASHA@example.com" });
    expect(r.customer_created).toBe(false);
    expect((await customers()).length).toBe(before);
    expect((await rows(`select name from public.customers where id = '${r.customer_id}'`))[0].name).toBe("Asha Rao"); // the name is NOT overwritten
  });

  it("matches the Instagram handle with or without @ and any case", async () => {
    const a = await create({ name: "X", instagram: "ASHA.RAO" });
    const b = await create({ name: "X", instagram: "@asha.rao" });
    expect(a.customer_created).toBe(false);
    expect(b.customer_id).toBe(a.customer_id);
  });

  it("matches a phone across formatting when both carry the same country code, and never across different country codes", async () => {
    const base = await create({ name: "Phone Person", phone: "+919811122233" });
    expect(base.customer_created).toBe(true);
    for (const p of ["+91 98111 22233", "+(91) 98111-22233", "(+91) 98111 22233", "0091 98111 22233"]) {
      const r = await create({ name: "Same", phone: p });
      expect({ p, same: r.customer_id === base.customer_id, created: r.customer_created }).toEqual({ p, same: true, created: false });
    }
    const uk = await create({ name: "Other Country", phone: "+44 98111 22233" });   // same ten digits, different country: a different person
    expect(uk.customer_created).toBe(true);
    expect(uk.customer_id).not.toBe(base.customer_id);
    const tail = await create({ name: "Tail", phone: "+1 555 111 2233" });         // same last digits only
    expect(tail.customer_created).toBe(true);
  });
  it("two numbers with no country code match on their last ten digits", async () => {
    const base = await create({ name: "Local", phone: "98222 33344" });
    const r = await create({ name: "Local again", phone: "098222 33344" });
    expect(r).toMatchObject({ customer_id: base.customer_id, customer_created: false });
  });
  it("a number with a country code against one without is NOT matched automatically: a new customer is made and the possible match is returned", async () => {
    const base = await create({ name: "Intl", phone: "+91 98333 44455" });
    const r = await create({ name: "Maybe Same", phone: "98333 44455" });
    expect(r).toMatchObject({ customer_created: true, customer_ambiguous: false });
    expect(r.customer_id).not.toBe(base.customer_id);
    expect(r.customer_possible_matches).toEqual([base.customer_id]);
    const back = await create({ name: "Maybe Same 2", phone: "+91 98333 44455" });   // the explicit side still matches its own kind
    expect(back).toMatchObject({ customer_id: base.customer_id, customer_created: false });
  });
  it("junk and implausible phone numbers never match anyone and never block", async () => {
    for (const p of ["0000000000", "1234567890", "12345", "1212121212", "Not recorded"]) {
      const a = await create({ name: `Junk ${p}`, phone: p });
      const b = await create({ name: `Junk again ${p}`, phone: p });
      expect({ p, a: a.customer_created, b: b.customer_created, same: a.customer_id === b.customer_id }).toEqual({ p, a: true, b: true, same: false });
    }
  });

  it("an email match wins over a phone that belongs to somebody else, and the other person is left alone", async () => {
    const a = await create({ name: "Alpha", email: "alpha@example.com", phone: "+14155550001" });
    const b = await create({ name: "Beta", email: "beta@example.com", phone: "+14155550002" });
    const r = await create({ name: "Alpha again", email: "alpha@example.com", phone: "+14155550002" });
    expect(r.customer_id).toBe(a.customer_id);
    expect((await rows(`select phone from public.customers where id = '${a.customer_id}'`))[0].phone).toBe("+14155550001"); // not overwritten
    expect((await rows(`select phone from public.customers where id = '${b.customer_id}'`))[0].phone).toBe("+14155550002");
  });

  it("fills blank fields on a matched customer, and never overwrites a filled one", async () => {
    const a = await create({ name: "Fill Me", email: "fill@example.com" });
    await create({ name: "Fill Me", email: "fill@example.com", phone: "+442071838750", instagram: "fillme", city: "London" });
    await create({ name: "Fill Me", email: "fill@example.com", phone: "+14155559999", instagram: "other", city: "Paris" });
    expect((await rows(`select phone, instagram, city from public.customers where id = '${a.customer_id}'`))[0]).toEqual({ phone: "+442071838750", instagram: "fillme", city: "London" });
  });

  it("two customers already share a detail: nothing is linked or created, the enquiry is still saved, and the caller is told", async () => {
    // legacy duplicates (recorded before the identity trigger existed): the trigger is switched off only to build the fixture
    await db.exec(`alter table public.customers disable trigger customers_guard_identity;
      insert into public.customers (org_id, name, email) values ('${ORG_A}', 'Twin One', 'twin@example.com'), ('${ORG_A}', 'Twin Two', 'twin@example.com');
      alter table public.customers enable trigger customers_guard_identity;`);
    const before = (await customers()).length;
    const r = await create({ name: "Twin", email: "twin@example.com" });
    expect(r).toMatchObject({ duplicate: false, customer_id: null, customer_created: false, customer_ambiguous: true });
    expect((await customers()).length).toBe(before);
    expect((await rows(`select customer_id from public.enquiries where id = '${r.id}'`))[0].customer_id).toBeNull();
  });

  it("is scoped to the organisation: another organisation's customer with the same email is never matched or touched", async () => {
    await db.exec(`insert into public.customers (id, org_id, name, email) values ('${uid()}', '${ORG_B}', 'B Customer', 'shared@example.com')`);
    const r = await create({ name: "A Customer", email: "shared@example.com" });
    expect(r.customer_created).toBe(true);
    expect((await customers(ORG_B)).filter((c) => c.email === "shared@example.com")).toHaveLength(1);
    expect((await rows(`select org_id from public.customers where id = '${r.customer_id}'`))[0].org_id).toBe(ORG_A);
  });

  it("a failure after the customer is created (a bad product) rolls the new customer back with the enquiry: no orphans", async () => {
    const before = { c: (await customers()).length, e: Number((await rows("select count(*)::int n from public.enquiries"))[0].n) };
    const msg = await fails(STAFF, `select public.create_b2c_enquiry('${ORG_A}', 'instagram', null, '${uid()}', 's', 'orphan test', '{"name":"Orphan","email":"orphan@example.com"}'::jsonb)`);
    expect(msg).toMatch(/foreign key/);
    expect({ c: (await customers()).length, e: Number((await rows("select count(*)::int n from public.enquiries"))[0].n) }).toEqual(before);
  });

  it("a repeat of the same message from a brand-new person is a duplicate of the first (same enquiry, no second customer)", async () => {
    const a = await create({ name: "Repeat", email: "repeat@example.com" }, { msg: "Exactly this message" });
    const before = (await customers()).length;
    const b = await create({ name: "Repeat", email: "repeat@example.com" }, { msg: "Exactly this message" });
    expect(b).toMatchObject({ duplicate: true, id: a.id, customer_id: a.customer_id });
    expect((await customers()).length).toBe(before);
    const c = await create({ name: "Repeat", email: "repeat@example.com" }, { msg: "Exactly this message", source: "whatsapp" }); // another channel is not a duplicate
    expect(c.duplicate).toBe(false);
  });

  it("an existing customer id is used as given and no customer details are needed", async () => {
    const known = (await customers())[0].id as string;
    const r = await create(null, { customerId: known });
    expect(r).toMatchObject({ customer_id: known, customer_created: false });
  });

  it("a new customer without a name is refused and nothing is written", async () => {
    const before = (await customers()).length;
    expect(await fails(STAFF, `select public.create_b2c_enquiry('${ORG_A}', 'instagram', null, null, 's', 'noname', '{"email":"noname@example.com"}'::jsonb)`)).toMatch(/needs a name/);
    expect((await customers()).length).toBe(before);
  });

  it("a viewer, a person in another organisation and a signed-out caller cannot create an enquiry or a customer", async () => {
    const before = (await customers()).length;
    const sql = (org: string) => `select public.create_b2c_enquiry('${org}', 'instagram', null, null, 's', 'denied ${++seq}', '{"name":"Denied","email":"denied${seq}@example.com"}'::jsonb)`;
    expect(await fails(VIEWER, sql(ORG_A))).toMatch(/row-level security|permission denied/);
    expect(await fails(OWNER_B, sql(ORG_A))).toMatch(/row-level security|permission denied/);
    expect(await fails(null, sql(ORG_A))).toMatch(/row-level security|permission denied/);
    expect(await fails(NOBODY, sql(ORG_A))).toMatch(/row-level security|permission denied/);
    expect((await customers()).length).toBe(before);
  });

  it("the old 6-argument calling form still works (the new argument is optional)", async () => {
    const r = await as(STAFF, () => db.query<Row>(`select public.create_b2c_enquiry('${ORG_A}', 'instagram', null, null, 's', 'six args ${++seq}') as r`));
    expect(r.rows[0].r).toMatchObject({ duplicate: false, customer_id: null, customer_created: false });
  });
});

describe("follow-up tasks (DB-backed)", () => {
  const ref = () => `/b2c?enquiry=${uid()}`;
  const task = (r: string, status = "open", org = ORG_A) => `insert into public.tasks (org_id, title, source, related_ref, status) values ('${org}', 'Follow up: x', 'B2C enquiry', '${r}', '${status}')`;

  it("only one open follow-up can exist per enquiry; done and postponed ones do not count", async () => {
    const r = ref();
    await db.exec(task(r));
    expect(await fails(STAFF, task(r))).toMatch(/unique|duplicate key/);
    await db.exec(task(r, "done")); await db.exec(task(r, "postponed")); await db.exec(task(r, "done"));
    expect(Number((await rows(`select count(*)::int n from public.tasks where related_ref = '${r}'`))[0].n)).toBe(4);
  });

  it("another enquiry, another organisation and non-B2C tasks are not affected by the index", async () => {
    const r = ref();
    await db.exec(task(r));
    await db.exec(task(r, "open", ORG_B));                                            // same ref string in another organisation
    await db.exec(`insert into public.tasks (org_id, title, source, related_ref) values ('${ORG_A}', 'a', 'Manual', '${r}'), ('${ORG_A}', 'b', 'Manual', '${r}')`);
    expect(Number((await rows(`select count(*)::int n from public.tasks where related_ref = '${r}'`))[0].n)).toBe(4);
  });

  it("re-opening a done follow-up while another is open is refused by the index", async () => {
    const r = ref();
    await db.exec(task(r, "done")); await db.exec(task(r));
    expect(await fails(STAFF, `update public.tasks set status = 'open' where related_ref = '${r}' and status = 'done'`)).toMatch(/unique|duplicate key/);
  });

  it("a B2C follow-up cannot be moved to another enquiry, another source or another organisation", async () => {
    const r = ref();
    await db.exec(task(r));
    expect(await fails(STAFF, `update public.tasks set related_ref = '${ref()}' where related_ref = '${r}'`)).toMatch(/cannot be moved/);
    expect(await fails(STAFF, `update public.tasks set source = 'Manual' where related_ref = '${r}'`)).toMatch(/cannot be moved/);
    expect(await fails(OWNER, `update public.tasks set org_id = '${ORG_B}' where related_ref = '${r}'`)).not.toBeNull();
    expect(await fails(STAFF, `update public.tasks set title = 'Follow up: renamed', priority = 'high' where related_ref = '${r}'`)).toBeNull(); // ordinary edits still work
  });

  it("a viewer cannot create or change a follow-up, and another organisation cannot see it", async () => {
    const r = ref();
    await db.exec(task(r));
    expect(await fails(VIEWER, task(ref()))).toMatch(/row-level security/);
    await as(VIEWER, () => db.exec(`update public.tasks set status = 'done' where related_ref = '${r}'`));
    expect((await rows(`select status from public.tasks where related_ref = '${r}'`))[0].status).toBe("open");        // a viewer's update touches no row
    expect(await as(OWNER_B, async () => (await db.query(`select 1 from public.tasks where related_ref = '${r}' and org_id = '${ORG_A}'`)).rows.length)).toBe(0);
  });
});

describe("the migration file", () => {
  it("says it is unapplied, and does not touch RLS or grants beyond its own function", () => {
    const sql = mig("20261120000000_b2c_reliability");
    expect(sql).toMatch(/NOT APPLIED/);
    expect(sql).not.toMatch(/disable row level security|drop policy|alter policy|drop table|delete from/i);
  });
});
