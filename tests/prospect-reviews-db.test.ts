/** Migration 20261124000000_prospect_reviews, run as real SQL in PGlite on top of the earlier migrations (Supabase's auth pieces are stubbed; nothing hosted is touched).
/** Proves: decisions are remembered per organisation, rejections carry a reason, history is append-only, reviewer/time cannot be spoofed, RLS and grants hold, nothing existing changed. */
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
const BASE = ["20261101000000_foundation", "20261113000000_product_description_image", "20261114000000_b2c_enquiries", "20261115000000_b2b_lead_integrity", "20261116000000_b2b_lead_tasks", "20261117000000_b2b_lead_activities", "20261119000000_b2b_won_handoff", "20261120000000_b2c_reliability", "20261121000000_customer_identity"];
const NEW = "20261124000000_prospect_reviews";
const lit = (v: string | null) => (v === null ? "null" : `'${v.replace(/'/g, "''")}'`);
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- rows returned by test SQL, asserted field by field
let db: PGlite;
const rows = async (sql: string): Promise<Row[]> => (await db.query<Row>(sql)).rows;
async function as<T>(sub: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`select set_config('request.jwt.sub', '${sub}', false); set role authenticated;`);
  try { return await fn(); } finally { await db.exec("reset role; select set_config('request.jwt.sub', '', false);"); }
}
const fails = (sub: string, sql: string): Promise<string | null> => as(sub, async () => { try { await db.query(sql); return null; } catch (e) { return (e as Error).message; } });
const review = (sub: string, o: { org?: string; ref: string; decision: string; reason?: string | null; note?: string | null; retailer?: string | null; provider?: string }) =>
  as(sub, async () => (await db.query<Row>(`select * from public.record_prospect_review('${o.org ?? ORG_A}', '${o.provider ?? "local_test"}', ${lit(o.ref)}, '${o.decision}', ${lit(o.reason ?? null)}, ${lit(o.note ?? null)}, ${o.retailer ? lit(o.retailer) : "null"})`)).rows[0]);
const snapshot = async () => ({
  policies: await rows("select tablename, policyname, cmd, qual, with_check from pg_policies where schemaname = 'public' and tablename not like 'prospect_%' order by 1, 2"),
  grants: await rows("select table_name, grantee, privilege_type from information_schema.role_table_grants where table_schema = 'public' and table_name not like 'prospect_%' and grantee in ('anon','authenticated') order by 1, 2, 3"),
  tables: await rows("select table_name from information_schema.tables where table_schema = 'public' and table_name not like 'prospect_%' order by 1"),
  functions: await rows("select p.proname, md5(pg_get_functiondef(p.oid)) as h from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','private') and p.proname not like '%prospect_review%' order by 1"),
});
let before: Awaited<ReturnType<typeof snapshot>>;
let after: Awaited<ReturnType<typeof snapshot>>;
let retailerA: string;
let retailerB: string;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(stub);
  for (const m of BASE) await db.exec(mig(m));
  await db.exec(`
    insert into auth.users (id, raw_user_meta_data) values ('${OWNER}','{}'),('${STAFF}','{}'),('${VIEWER}','{}'),('${OWNER_B}','{}');
    insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B');
    insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER}','owner'),('${ORG_A}','${STAFF}','staff'),('${ORG_A}','${VIEWER}','viewer'),('${ORG_B}','${OWNER_B}','owner');`);
  retailerA = (await rows(`insert into public.retailers (org_id, business) values ('${ORG_A}', 'Shop A') returning id`))[0].id;
  retailerB = (await rows(`insert into public.retailers (org_id, business) values ('${ORG_B}', 'Shop B') returning id`))[0].id;
  before = await snapshot();
  await db.exec(mig(NEW));
  after = await snapshot();
}, 90000);
afterAll(async () => { await db.close(); });

describe("recording a prospect decision", () => {
  it("a rejection is stored with its reason, reviewer and time", async () => {
    const r = await review(STAFF, { ref: "LOCALTEST_2", decision: "rejected", reason: "wrong_category", note: "Clothing only" });
    expect(r).toMatchObject({ decision: "rejected", reason: "wrong_category", note: "Clothing only", reviewed_by: STAFF, review_count: 1, org_id: ORG_A });
    expect(r.reviewed_at).toBeTruthy();
  });
  it("a rejection without a reason, or a reason on an acceptance, is refused", async () => {
    expect(await fails(STAFF, `select * from public.record_prospect_review('${ORG_A}', 'local_test', 'X1', 'rejected')`)).toMatch(/reason_shape/);
    expect(await fails(STAFF, `select * from public.record_prospect_review('${ORG_A}', 'local_test', 'X2', 'accepted', 'other')`)).toMatch(/reason_shape/);
    expect(await fails(STAFF, `select * from public.record_prospect_review('${ORG_A}', 'local_test', 'X3', 'rejected', 'because')`)).toMatch(/check/i);
  });
  it("an accepted candidate may point at its retailer; a retailer from another organisation or on a rejection is refused", async () => {
    const r = await review(STAFF, { ref: "LOCALTEST_1", decision: "accepted", retailer: retailerA });
    expect(r).toMatchObject({ decision: "accepted", retailer_id: retailerA, reason: null });
    expect(await fails(STAFF, `select * from public.record_prospect_review('${ORG_A}', 'local_test', 'X4', 'accepted', null, null, '${retailerB}')`)).toMatch(/another organisation/);
    expect(await fails(STAFF, `select * from public.record_prospect_review('${ORG_A}', 'local_test', 'X5', 'rejected', 'other', null, '${retailerA}')`)).toMatch(/retailer_only_when_accepted/);
  });
  it("a deferred ('not now') decision needs no reason", async () => {
    expect(await review(OWNER, { ref: "LOCALTEST_3", decision: "deferred" })).toMatchObject({ decision: "deferred", reason: null });
  });
  it("only the invented 'local_test' provider is allowed, and an over-long note or reference is refused", async () => {
    expect(await fails(STAFF, `select * from public.record_prospect_review('${ORG_A}', 'google_places', 'ChIJ1', 'deferred')`)).toMatch(/check/i);
    expect(await fails(STAFF, `select * from public.record_prospect_review('${ORG_A}', 'local_test', 'N1', 'deferred', null, '${"x".repeat(301)}')`)).toMatch(/check/i);
    expect(await fails(STAFF, `select * from public.record_prospect_review('${ORG_A}', 'local_test', '${"y".repeat(201)}', 'deferred')`)).toMatch(/check/i);
  });
});

describe("changing a decision keeps the history", () => {
  it("re-reviewing the same candidate updates the current row, counts the review, and appends history", async () => {
    await review(STAFF, { ref: "LOCALTEST_9", decision: "rejected", reason: "not_a_fit" });
    const r = await review(OWNER, { ref: "LOCALTEST_9", decision: "deferred" });
    expect(r).toMatchObject({ decision: "deferred", reason: null, reviewed_by: OWNER, review_count: 2 });
    expect((await rows(`select count(*)::int as n from public.prospect_reviews where place_ref = 'LOCALTEST_9'`))[0].n).toBe(1);
    const h = await rows(`select decision, reason, reviewed_by from public.prospect_review_history where place_ref = 'LOCALTEST_9' order by reviewed_at, id`);
    expect(h.map((x) => x.decision)).toEqual(["rejected", "deferred"]);
    expect(h[0]).toMatchObject({ reason: "not_a_fit", reviewed_by: STAFF });
  });
  it("every first decision also wrote one history row", async () => {
    expect((await rows(`select count(*)::int as n from public.prospect_review_history where place_ref = 'LOCALTEST_2'`))[0].n).toBe(1);
  });
  it("the history cannot be written, changed or deleted by a client, directly", async () => {
    expect(await fails(OWNER, `insert into public.prospect_review_history (org_id, provider, place_ref, decision, reviewed_at) values ('${ORG_A}','local_test','Z','deferred', now())`)).toMatch(/permission denied/);
    expect(await fails(OWNER, `update public.prospect_review_history set decision = 'accepted'`)).toMatch(/permission denied/);
    expect(await fails(OWNER, `delete from public.prospect_review_history`)).toMatch(/permission denied/);
  });
  it("a review row cannot be deleted, and its candidate or organisation cannot be changed", async () => {
    expect(await fails(OWNER, `delete from public.prospect_reviews`)).toMatch(/permission denied/);
    expect(await fails(OWNER, `update public.prospect_reviews set place_ref = 'other' where place_ref = 'LOCALTEST_2'`)).toMatch(/cannot change/);
    expect(await fails(OWNER, `update public.prospect_reviews set org_id = '${ORG_B}' where place_ref = 'LOCALTEST_2'`)).toMatch(/cannot change|row-level/);
  });
});

describe("who and when cannot be spoofed", () => {
  it("a direct insert that names another reviewer and an old date is overwritten by the database", async () => {
    await as(STAFF, () => db.query(`insert into public.prospect_reviews (org_id, provider, place_ref, decision, reviewed_by, reviewed_at, review_count) values ('${ORG_A}','local_test','SPOOF','deferred','${OWNER}','2001-01-01', 99)`));
    const r = (await rows(`select reviewed_by, reviewed_at > now() - interval '1 minute' as fresh, review_count from public.prospect_reviews where place_ref = 'SPOOF'`))[0];
    expect(r).toMatchObject({ reviewed_by: STAFF, fresh: true, review_count: 1 });
  });
});

describe("access control", () => {
  it("a viewer can read but not write; an anonymous caller can do neither", async () => {
    expect(await fails(VIEWER, `select * from public.record_prospect_review('${ORG_A}', 'local_test', 'V1', 'deferred')`)).toMatch(/row-level security/);
    expect((await as(VIEWER, () => db.query(`select 1 from public.prospect_reviews`))).rows.length).toBeGreaterThan(0);
    await db.exec("set role anon");
    let denied = false;
    try { await db.query("select * from public.prospect_reviews"); } catch { denied = true; } finally { await db.exec("reset role"); }
    expect(denied).toBe(true);
  });
  it("another organisation neither sees nor writes this organisation's decisions", async () => {
    expect((await as(OWNER_B, () => db.query(`select 1 from public.prospect_reviews`))).rows).toHaveLength(0);
    expect((await as(OWNER_B, () => db.query(`select 1 from public.prospect_review_history`))).rows).toHaveLength(0);
    expect(await fails(OWNER_B, `select * from public.record_prospect_review('${ORG_A}', 'local_test', 'B1', 'deferred')`)).toMatch(/row-level security/);
  });
  it("the same candidate can be reviewed independently by each organisation", async () => {
    const b = await review(OWNER_B, { org: ORG_B, ref: "LOCALTEST_2", decision: "accepted" });
    expect(b).toMatchObject({ org_id: ORG_B, decision: "accepted" });
    expect((await rows(`select decision from public.prospect_reviews where org_id = '${ORG_A}' and place_ref = 'LOCALTEST_2'`))[0].decision).toBe("rejected");
  });
});

describe("housekeeping by foreign keys is not a decision", () => {
  it("deleting the retailer of an accepted candidate clears the link without counting a review or adding history", async () => {
    const shop = (await rows(`insert into public.retailers (org_id, business) values ('${ORG_A}', 'Temp shop') returning id`))[0].id;
    await review(STAFF, { ref: "FK1", decision: "accepted", retailer: shop });
    const b = (await rows(`select review_count, reviewed_at from public.prospect_reviews where place_ref = 'FK1'`))[0];
    const hb = (await rows(`select count(*)::int as n from public.prospect_review_history where place_ref = 'FK1'`))[0].n;
    await db.exec(`delete from public.retailers where id = '${shop}'`);
    const a = (await rows(`select retailer_id, review_count, reviewed_at, decision from public.prospect_reviews where place_ref = 'FK1'`))[0];
    expect(a).toMatchObject({ retailer_id: null, review_count: b.review_count, decision: "accepted" });
    expect(String(a.reviewed_at)).toBe(String(b.reviewed_at));
    expect((await rows(`select count(*)::int as n from public.prospect_review_history where place_ref = 'FK1'`))[0].n).toBe(hb);
  });
  it("deleting the reviewer's account clears reviewed_by without adding history", async () => {
    const tmp = "33333333-0000-0000-0000-000000000009";
    await db.exec(`insert into auth.users (id, raw_user_meta_data) values ('${tmp}','{}'); insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${tmp}','staff');`);
    await review(tmp, { ref: "FK2", decision: "deferred" });
    const hb = (await rows(`select count(*)::int as n from public.prospect_review_history where place_ref = 'FK2'`))[0].n;
    await db.exec(`delete from public.memberships where user_id = '${tmp}'; delete from auth.users where id = '${tmp}'`);
    expect((await rows(`select reviewed_by, review_count from public.prospect_reviews where place_ref = 'FK2'`))[0]).toMatchObject({ reviewed_by: null, review_count: 1 });
    expect((await rows(`select count(*)::int as n from public.prospect_review_history where place_ref = 'FK2'`))[0].n).toBe(hb);
  });
});

describe("nothing existing changed", () => {
  it("policies, grants, tables and every existing function are identical before and after, apart from the new objects", () => {
    expect(after).toEqual(before);
  });
  it("the migration only creates prospect_* objects", () => {
    const sql = mig(NEW).replace(/--.*$/gm, "");
    const alters = [...sql.matchAll(/alter table\s+(\S+)/gi)].map((m) => m[1]);
    expect(alters.every((t) => /prospect_review/.test(t))).toBe(true);
    expect(sql).not.toMatch(/drop (table|policy|function)|create or replace function (?!private\.(guard|log)_prospect_review|public\.record_prospect_review)/i);
  });
  it("the documented rollback runs cleanly", async () => {
    await db.exec(`drop function public.record_prospect_review(uuid, text, text, text, text, text, uuid); drop table public.prospect_review_history; drop table public.prospect_reviews; drop function private.guard_prospect_review(); drop function private.log_prospect_review();`);
    expect((await rows("select table_name from information_schema.tables where table_name like 'prospect_%'"))).toEqual([]);
  });
});
