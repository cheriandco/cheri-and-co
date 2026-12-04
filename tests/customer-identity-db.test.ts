/** Customer identity migration (20261121000000), run as real SQL in an in-process Postgres (PGlite; Supabase's own pieces are stubbed, nothing hosted is touched).
 *
 *  Proves: the SQL normalisers agree with the TypeScript rule on the same value tables; the BEFORE INSERT OR UPDATE trigger on customers refuses a second customer
 *  with a shared email, Instagram handle or phone (and only a strong match), for every writer, per organisation; existing duplicates never block an edit or the
 *  migration; stored values are kept as typed; the report changes nothing; the rollback restores the previous function bodies and removes everything new.
 *  PGlite is single-connection, so concurrent behaviour is tests/customer-identity-concurrency.test.ts (needs CHERI_PG_MODULES). */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareCustomers, normEmail, normHandle, phoneInfo } from "@/lib/customer-identity";
import { EMAILS, HANDLES, PHONE_KEYS, PHONE_PAIRS } from "./fixtures/identity-cases";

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
const CHAIN = ["20261101000000_foundation", "20261104000000_security_hardening", "20261113000000_product_description_image", "20261114000000_b2c_enquiries", "20261115000000_b2b_lead_integrity", "20261116000000_b2b_lead_tasks", "20261117000000_b2b_lead_activities", "20261119000000_b2b_won_handoff", "20261120000000_b2c_reliability"];
const NEW = "20261121000000_customer_identity";
const mig = (n: string) => readFileSync(`supabase/migrations/${n}.sql`, "utf8");
const lit = (v: string | null) => (v === null ? "null" : `'${v.replace(/'/g, "''")}'`);
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- rows returned by test SQL, asserted field by field

async function boot(withNew: boolean): Promise<PGlite> {
  const d = new PGlite();
  await d.exec(stub);
  for (const m of withNew ? [...CHAIN, NEW] : CHAIN) await d.exec(mig(m));
  await d.exec(`
    insert into auth.users (id, raw_user_meta_data) values ('${OWNER}','{}'),('${STAFF}','{}'),('${VIEWER}','{}'),('${OWNER_B}','{}');
    insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B');
    insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER}','owner'),('${ORG_A}','${STAFF}','staff'),('${ORG_A}','${VIEWER}','viewer'),('${ORG_B}','${OWNER_B}','owner');`);
  return d;
}

let db: PGlite;
const rows = async (sql: string): Promise<Row[]> => (await db.query<Row>(sql)).rows;
async function as<T>(sub: string | null, fn: () => Promise<T>): Promise<T> {
  await db.exec(`select set_config('request.jwt.sub', '${sub ?? ""}', false); set role ${sub ? "authenticated" : "anon"};`);
  try { return await fn(); } finally { await db.exec("reset role; select set_config('request.jwt.sub', '', false);"); }
}
/** Runs SQL as a user and returns the database error (message, code, constraint, detail) or null. */
async function failure(sub: string | null, sql: string): Promise<{ message: string; code?: string; constraint?: string; detail?: string } | null> {
  return as(sub, async () => { try { await db.query(sql); return null; } catch (e) { return e as { message: string; code?: string; constraint?: string; detail?: string }; } });
}
let seq = 0;
const ins = (org: string, c: { name?: string; email?: string | null; phone?: string | null; instagram?: string | null }) =>
  `insert into public.customers (org_id, name, email, phone, instagram) values ('${org}', ${lit(c.name ?? `Customer ${++seq}`)}, ${lit(c.email ?? null)}, ${lit(c.phone ?? null)}, ${lit(c.instagram ?? null)}) returning id`;
const add = async (sub: string, org: string, c: Parameters<typeof ins>[1]): Promise<string> => as(sub, async () => (await db.query<Row>(ins(org, c))).rows[0].id);
/** Builds legacy duplicates (recorded before the trigger existed): the trigger is switched off only to create the fixture. */
async function legacy(org: string, items: Parameters<typeof ins>[1][]): Promise<string[]> {
  await db.exec("alter table public.customers disable trigger customers_guard_identity");
  try { return (await Promise.all(items.map((c) => db.query<Row>(ins(org, c))))).map((r) => r.rows[0].id); }
  finally { await db.exec("alter table public.customers enable trigger customers_guard_identity"); }
}

beforeAll(async () => { db = await boot(true); }, 120000);
afterAll(async () => { await db.close(); });

describe("SQL normalisers agree with the TypeScript rule", () => {
  it("email", async () => { for (const [raw, want] of EMAILS) { expect((await rows(`select private.norm_email(${lit(raw)}) v`))[0].v, String(raw)).toBe(want); expect(normEmail(raw)).toBe(want); } });
  it("Instagram handle", async () => { for (const [raw, want] of HANDLES) { expect((await rows(`select private.norm_handle(${lit(raw)}) v`))[0].v, String(raw)).toBe(want); expect(normHandle(raw)).toBe(want); } });
  it("phone key", async () => { for (const [raw, want] of PHONE_KEYS) { expect((await rows(`select private.norm_phone(${lit(raw)}) v`))[0].v, String(raw)).toBe(want); expect(phoneInfo(raw)?.key ?? null).toBe(want); } });
  it("phone relationship: strong (equal keys), possible, or none", async () => {
    for (const [a, b, want] of PHONE_PAIRS) {
      const r = (await rows(`select private.norm_phone(${lit(a)}) ka, private.norm_phone(${lit(b)}) kb, private.phone_possible(${lit(a)}, ${lit(b)}) poss`))[0];
      const sql = r.ka !== null && r.ka === r.kb ? "strong" : r.poss ? "possible" : "none";
      expect({ a, b, sql }).toEqual({ a, b, sql: want });
      expect(compareCustomers({ phone: a }, { phone: b }).strong.includes("phone") ? "strong" : compareCustomers({ phone: a }, { phone: b }).possible.length ? "possible" : "none").toBe(want);
    }
  });
});

describe("the trigger is the common enforcement point", () => {
  it("refuses a second customer with the same email (any case or spacing), with a typed error", async () => {
    await add(STAFF, ORG_A, { email: "Dup1@Example.com" });
    const e = await failure(STAFF, ins(ORG_A, { email: "  dup1@EXAMPLE.com " }));
    expect(e).toMatchObject({ code: "23505", constraint: "customers_identity" });
    expect(e?.message).toMatch(/already has this email address/);
    expect(e?.detail).toMatch(/customers_identity field=email id=/);
  });
  it("refuses the same Instagram handle with or without @", async () => {
    await add(STAFF, ORG_A, { instagram: "@dup.handle" });
    expect((await failure(STAFF, ins(ORG_A, { instagram: "DUP.handle" })))?.detail).toMatch(/field=instagram/);
    expect((await failure(STAFF, ins(ORG_A, { instagram: "@@dup.handle" })))?.code).toBe("23505");
  });
  it("refuses the same phone under the approved policy, and nothing weaker", async () => {
    await add(STAFF, ORG_A, { phone: "+91 91111 22222" });
    expect((await failure(STAFF, ins(ORG_A, { phone: "0091 (91111) 22222" })))?.detail).toMatch(/field=phone/);
    expect(await failure(STAFF, ins(ORG_A, { phone: "+44 91111 22222" }))).toBeNull();      // different country code: a different person
    expect(await failure(STAFF, ins(ORG_A, { phone: "91111 22222" }))).toBeNull();         // only one side has a country code: a possible match, never a conflict
    await add(STAFF, ORG_A, { phone: "98000 11122" });
    expect((await failure(STAFF, ins(ORG_A, { phone: "098000 11122" })))?.code).toBe("23505"); // neither has one: last ten digits
  });
  it("never conflicts on junk phone numbers, invalid emails or empty values", async () => {
    for (const phone of ["0000000000", "1234567890", "12345", "1212121212", "Not recorded"]) {
      await add(STAFF, ORG_A, { phone });
      expect(await failure(STAFF, ins(ORG_A, { phone })), phone).toBeNull();
    }
    await add(STAFF, ORG_A, { email: "not an email" });
    expect(await failure(STAFF, ins(ORG_A, { email: "not an email" }))).toBeNull();
    expect(await failure(STAFF, ins(ORG_A, {}))).toBeNull();
    expect(await failure(STAFF, ins(ORG_A, {}))).toBeNull();
  });
  it("never conflicts on a name", async () => {
    await add(STAFF, ORG_A, { name: "Same Name" });
    expect(await failure(STAFF, ins(ORG_A, { name: "Same Name" }))).toBeNull();
  });
  it("is per organisation: the same details in another organisation are fine", async () => {
    await add(STAFF, ORG_A, { email: "iso@example.com", phone: "+91 92222 33333", instagram: "iso.one" });
    expect(await failure(OWNER_B, ins(ORG_B, { email: "iso@example.com", phone: "+91 92222 33333", instagram: "iso.one" }))).toBeNull();
  });
  it("keeps exactly what was typed: it checks, it never rewrites", async () => {
    const id = await add(STAFF, ORG_A, { email: "  Typed@Example.COM ", instagram: "@Typed.One", phone: "+91 (93333) 44444" });
    expect((await rows(`select email, instagram, phone from public.customers where id = '${id}'`))[0]).toEqual({ email: "  Typed@Example.COM ", instagram: "@Typed.One", phone: "+91 (93333) 44444" });
  });
  it("an edit that adds someone else's detail is refused; an edit that changes only the spelling of its own is not", async () => {
    const a = await add(STAFF, ORG_A, { name: "Edit A", email: "edit.a@example.com" });
    await add(STAFF, ORG_A, { name: "Edit B", email: "edit.b@example.com", phone: "+91 94444 55555" });
    expect((await failure(STAFF, `update public.customers set email = 'EDIT.B@example.com' where id = '${a}'`))?.code).toBe("23505");
    expect((await failure(STAFF, `update public.customers set phone = '+91 94444 55555' where id = '${a}'`))?.code).toBe("23505");
    expect(await failure(STAFF, `update public.customers set email = 'Edit.A@Example.com', city = 'Pune' where id = '${a}'`)).toBeNull();
    expect((await rows(`select email from public.customers where id = '${a}'`))[0].email).toBe("Edit.A@Example.com");
  });
  it("existing duplicates never block an edit of other fields, and the migration itself builds over them", async () => {
    const [x, y] = await legacy(ORG_A, [{ name: "Legacy One", email: "legacy@example.com" }, { name: "Legacy Two", email: "legacy@example.com" }]);
    expect(await failure(STAFF, `update public.customers set city = 'Goa', name = 'Legacy One (edited)' where id = '${x}'`)).toBeNull();
    expect(await failure(STAFF, `update public.customers set city = 'Goa' where id = '${y}'`)).toBeNull();
    expect((await failure(STAFF, ins(ORG_A, { email: "legacy@example.com" })))?.code).toBe("23505");   // but no third one
    const again = await boot(false); // a database that already holds duplicates, then the migration
    await again.exec(`insert into public.customers (org_id, name, email) values ('${ORG_A}', 'D1', 'x@y.co'), ('${ORG_A}', 'D2', 'X@Y.co')`);
    await expect(again.exec(mig(NEW))).resolves.not.toThrow();
    expect(Number((await again.query<Row>("select count(*)::int n from public.customers")).rows[0].n)).toBe(2); // nothing merged or removed
    await again.close();
  });
  it("applies to every writer: a viewer is still refused by Row Level Security, and the trigger does not widen access", async () => {
    expect((await failure(VIEWER, ins(ORG_A, { email: "viewer@example.com" })))?.message).toMatch(/row-level security|permission denied/i);
    expect((await failure(OWNER_B, ins(ORG_A, { email: "outsider@example.com" })))?.message).toMatch(/row-level security|permission denied/i);
  });
  it("the helpers are not callable by anon", async () => {
    expect((await failure(null, "select private.norm_email('a@b.co')"))?.message).toMatch(/permission denied/i);
    expect((await failure(null, `select public.customer_duplicate_groups('${ORG_A}')`))?.message).toMatch(/permission denied/i);
  });
});

describe("B2C intake and the handoff use the same rule", () => {
  const enquire = (customer: Record<string, string>, msg: string) =>
    as(STAFF, async () => (await db.query<Row>(`select public.create_b2c_enquiry('${ORG_A}', 'instagram', null, null, 's', ${lit(msg)}, ${lit(JSON.stringify(customer))}::jsonb) as r`)).rows[0].r);
  it("a customer made by CRM is found by B2C, and the other way round, whatever the spelling", async () => {
    const crm = await add(STAFF, ORG_A, { name: "From CRM", email: "round.trip@example.com", phone: "+91 95555 66666" });
    const r = await enquire({ name: "Via B2C", email: "ROUND.trip@Example.com" }, "round trip 1");
    expect(r).toMatchObject({ customer_id: crm, customer_created: false });
    const made = await enquire({ name: "Fresh", email: "fresh.b2c@example.com", instagram: "@Fresh.B2C" }, "round trip 2");
    expect(made.customer_created).toBe(true);
    expect((await failure(STAFF, ins(ORG_A, { instagram: "fresh.b2c" })))?.code).toBe("23505");
  });
  it("B2C does not copy a detail that belongs to another customer when it fills blanks", async () => {
    const a = await add(STAFF, ORG_A, { name: "Fill A", email: "fill.a@example.com" });
    const b = await add(STAFF, ORG_A, { name: "Fill B", phone: "+91 96666 77777" });
    const r = await enquire({ name: "Fill", email: "fill.a@example.com", phone: "+91 96666 77777", instagram: "fill.a.ig" }, "fill 1");
    expect(r.customer_id).toBe(a); // email wins
    const after = (await rows(`select phone, instagram from public.customers where id = '${a}'`))[0];
    expect(after).toEqual({ phone: null, instagram: "fill.a.ig" }); // the phone is Fill B's, so it was not copied; the free Instagram handle was
    expect((await rows(`select phone from public.customers where id = '${b}'`))[0].phone).toBe("+91 96666 77777");
  });
  it("complete_lead_handoff takes the identity locks (the verbatim 20261119 text plus one line)", async () => {
    const src = (await rows("select prosrc from pg_proc where proname = 'complete_lead_handoff'"))[0].prosrc as string;
    expect(src).toContain("private.lock_customer_identity(p_org_id, v_email, v_phone, v_ig)");
    expect(src.indexOf("handoff-customer|")).toBeLessThan(src.indexOf("lock_customer_identity")); // organisation lock first, then identity locks
    const old = readFileSync("supabase/migrations/20261119000000_b2b_won_handoff.sql", "utf8");
    const oldBody = old.slice(old.indexOf("create or replace function public.complete_lead_handoff("));
    expect(oldBody).toContain("handoff-customer|");
  });
});

describe("the duplicate report", () => {
  it("lists groups and possible phone pairs, changes nothing, and is limited to the caller's organisation", async () => {
    const org = "cccccccc-0000-0000-0000-000000000003", owner = "33333333-0000-0000-0000-000000000001";
    await db.exec(`insert into auth.users (id, raw_user_meta_data) values ('${owner}','{}'); insert into public.organizations (id, name) values ('${org}', 'Org C');
      insert into public.memberships (org_id, user_id, role) values ('${org}','${owner}','owner')`);
    const [a, b] = await legacy(org, [{ name: "R1", email: "rep@example.com", phone: "+91 97777 88888" }, { name: "R2", email: "REP@example.com", phone: "97777 88888" }]);
    await legacy(org, [{ name: "R3", instagram: "@rep.ig" }, { name: "R4", instagram: "rep.ig" }, { name: "Solo", email: "solo@example.com" }]);
    const before = JSON.stringify(await rows(`select * from public.customers where org_id = '${org}' order by id`));
    const report = await as(owner, async () => (await db.query<Row>(`select public.customer_duplicate_groups('${org}') r`)).rows[0].r);
    expect(report.groups.map((g: Row) => [g.field, g.customer_ids.length])).toEqual([["email", 2], ["instagram", 2]]);
    expect(report.groups[0]).toMatchObject({ field: "email", key: "rep@example.com" });
    expect([...report.groups[0].customer_ids].sort()).toEqual([a, b].sort()); // ids are random uuids, so compare as a set
    expect(report.possible).toEqual([{ customer_ids: [a, b].sort() }]);
    expect(JSON.stringify(await rows(`select * from public.customers where org_id = '${org}' order by id`))).toBe(before);
    const other = await as(OWNER_B, async () => (await db.query<Row>(`select public.customer_duplicate_groups('${org}') r`)).rows[0].r);
    expect(other).toEqual({ groups: [], possible: [] }); // another organisation sees nothing
  });
});

describe("rollback", () => {
  it("restores the previous function bodies exactly, removes everything the migration added, and changes no customer", async () => {
    const fresh = await boot(false);
    const bodies = async (d: PGlite) => (await d.query<Row>(`select proname, md5(prosrc) h from pg_proc where proname in ('norm_email','norm_phone','norm_handle','create_b2c_enquiry','complete_lead_handoff') order by proname`)).rows;
    const original = await bodies(fresh);
    await fresh.exec(mig(NEW));
    expect(await bodies(fresh)).not.toEqual(original); // the migration really changed them
    await fresh.exec(`insert into public.customers (org_id, name, email, phone) values ('${ORG_A}', 'Keep', 'Keep@Example.com', '+91 98000 00001')`);
    const customersBefore = JSON.stringify((await fresh.query<Row>("select * from public.customers")).rows);
    await fresh.exec(readFileSync("supabase/rollbacks/20261121000000_customer_identity.down.sql", "utf8"));
    expect(await bodies(fresh)).toEqual(original);
    const left = (await fresh.query<Row>(`select (select count(*) from pg_trigger where tgname = 'customers_guard_identity')::int t,
      (select count(*) from pg_indexes where indexname like 'customers_identity_%')::int i,
      (select count(*) from pg_proc where proname in ('lock_customer_identity','find_customers','phone_possible','phone_tail','phone_digits','phone_explicit','customer_duplicate_groups','guard_customer_identity'))::int f`)).rows[0];
    expect(left).toEqual({ t: 0, i: 0, f: 0 });
    expect(JSON.stringify((await fresh.query<Row>("select * from public.customers")).rows)).toBe(customersBefore);
    await fresh.exec(`insert into public.customers (org_id, name, email) values ('${ORG_A}', 'Dup now allowed', 'keep@example.com')`); // the old behaviour is back
    await fresh.close();
  });
  it("the migration can be applied again after a rollback", async () => {
    const fresh = await boot(false);
    await fresh.exec(mig(NEW));
    await fresh.exec(readFileSync("supabase/rollbacks/20261121000000_customer_identity.down.sql", "utf8"));
    await expect(fresh.exec(mig(NEW))).resolves.not.toThrow();
    await fresh.close();
  });
});
