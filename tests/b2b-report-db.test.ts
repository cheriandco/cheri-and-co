/** B2B sales report (B-6): the aggregate function, run as real SQL (foundation, B-1, B-3, B-4, B-6 migrations) in PGlite against a hand-built dataset
 *  whose every number is known in advance. Supabase's own pieces are stubbed; nothing here talks to a hosted project. */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "bbbbbbbb-0000-0000-0000-000000000002";
const ORG_EMPTY = "cccccccc-0000-0000-0000-000000000003";
const OWNER = "11111111-0000-0000-0000-000000000001";
const VIEWER = "11111111-0000-0000-0000-000000000003";
const OWNER_B = "22222222-0000-0000-0000-000000000001";
const OWNER_E = "33333333-0000-0000-0000-000000000001";
const OUTSIDER = "44444444-0000-0000-0000-000000000001";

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
const file = (n: string) => readFileSync(`supabase/migrations/${n}.sql`, "utf8");
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- the report is arbitrary JSON, asserted field by field below
const ago = (d: number) => `now() - interval '${d} days'`;

let db: PGlite;
async function as<T>(sub: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`select set_config('request.jwt.sub', '${sub}', false); set role authenticated;`);
  try { return await fn(); } finally { await db.exec("reset role; select set_config('request.jwt.sub', '', false);"); }
}
const report = (sub: string, org: string, from: string | null = null, to: string | null = null, stale = 14, bucket = "week"): Promise<Json> =>
  as(sub, async () => (await db.query<{ r: Json }>(
    `select public.b2b_sales_report('${org}', ${from ? `(${from})::timestamptz` : "null"}, ${to ? `(${to})::timestamptz` : "null"}, ${stale}, '${bucket}') as r`)).rows[0].r);
const failure = (sub: string, sql: string) => as(sub, async () => { try { await db.query(sql); return null; } catch (e) { return e as Error & { code?: string }; } });

let n = 0;
const id = (k: number) => `${String(k).padStart(8, "0")}-0000-4000-8000-${String(++n).padStart(12, "0")}`;
/** One retailer + lead, with the history and activities the dataset needs. Seeded with triggers off so every timestamp is exact. */
async function lead(o: { org?: string; source: string | null; stage: string; score: number | null; temp: string | null; category: string | null; location: string | null; created: number; idle: number; history: [string, number][]; acts?: [string, number][] }) {
  const org = o.org ?? ORG_A, r = id(1), l = id(2);
  const q = (v: string | null) => (v === null ? "null" : `'${v}'`);
  await db.exec(`
    insert into public.retailers (id, org_id, business, category, location) values ('${r}', '${org}', 'Shop ${n}', ${q(o.category)}, ${q(o.location)});
    insert into public.leads (id, org_id, retailer_id, stage, score, temperature, source, created_at, last_activity_at)
      values ('${l}', '${org}', '${r}', '${o.stage}', ${o.score ?? "null"}, ${q(o.temp)}, ${q(o.source)}, ${ago(o.created)}, ${ago(o.idle)});
    ${o.history.map(([s, d]) => `insert into public.lead_stage_history (org_id, lead_id, to_stage, created_at) values ('${org}', '${l}', '${s}', ${ago(d)});`).join("\n")}
    ${(o.acts ?? []).map(([t, d]) => `insert into public.lead_activities (org_id, lead_id, retailer_id, type, description, occurred_at) values ('${org}', '${l}', '${r}', '${t}', 'x', ${ago(d)});`).join("\n")}`);
  return l;
}
/** due: days from now (negative = in the past, i.e. overdue by that many days); null = no due date. */
const task = (l: string, trigger: string | null, status: string, due: number | null) =>
  db.exec(`insert into public.tasks (org_id, title, lead_id, trigger_key, status, due_at) values ('${ORG_A}', 'T${++n}', '${l}', ${trigger ? `'${trigger}'` : "null"}, '${status}', ${due === null ? "null" : `now() + interval '${due} days'`});`);

describe("B2B sales report function (real SQL, known dataset)", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(stub);
    for (const m of ["20261101000000_foundation", "20261104000000_security_hardening", "20261113000000_product_description_image", "20261114000000_b2c_enquiries", "20261115000000_b2b_lead_integrity", "20261116000000_b2b_lead_tasks", "20261117000000_b2b_lead_activities", "20261118000000_b2b_sales_report"]) await db.exec(file(m));
    await db.exec(`
      insert into auth.users (id, raw_user_meta_data) values ('${OWNER}','{}'),('${VIEWER}','{}'),('${OWNER_B}','{}'),('${OWNER_E}','{}'),('${OUTSIDER}','{}');
      insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B'), ('${ORG_EMPTY}', 'Empty');
      insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER}','owner'),('${ORG_A}','${VIEWER}','viewer'),('${ORG_B}','${OWNER_B}','owner'),('${ORG_EMPTY}','${OWNER_E}','owner');
      set session_replication_role = replica;`);
    // L1 manual / new / unscored / Saree, Pune: created 40d ago, active 2d ago, two interactions
    await lead({ source: "manual", stage: "new", score: null, temp: null, category: "Saree", location: "Pune", created: 40, idle: 2, history: [["new", 40]], acts: [["call", 2], ["note", 2]] });
    // L2 manual / won / 80 HOT: created 30d, history new, contacted, interested, won
    const l2 = await lead({ source: "manual", stage: "won", score: 80, temp: "HOT", category: "Saree", location: "Pune", created: 30, idle: 5, history: [["new", 30], ["contacted", 28], ["interested", 25], ["won", 5]], acts: [["whatsapp", 10], ["email", 40]] });
    // L3 NULL source / lost / 40 COLD: category written with different case and a trailing space
    await lead({ source: null, stage: "lost", score: 40, temp: "COLD", category: "saree ", location: "Mumbai", created: 20, idle: 15, history: [["new", 20], ["contacted", 18], ["lost", 15]] });
    // L4 referral / interested / 60 WARM / no category or location: stale (idle 20d), no interaction ever
    const l4 = await lead({ source: "referral", stage: "interested", score: 60, temp: "WARM", category: null, location: null, created: 40, idle: 20, history: [["new", 40], ["contacted", 30], ["interested", 20]] });
    // L5 referral / negotiation / a real score of 0 (COLD, not unscored) / Kurta, Pune
    const l5 = await lead({ source: "referral", stage: "negotiation", score: 0, temp: "COLD", category: "Kurta", location: "Pune", created: 3, idle: 1, history: [["new", 3], ["negotiation", 1]], acts: [["note", 1]] });
    await task(l4, "stage:interested", "open", -3);       // overdue by 3 days
    await task(l4, "stale", "postponed", null);           // pending, no due date
    await task(l5, null, "open", 2);                      // due in 2 days
    await task(l2, null, "done", -4);                     // done: not pending
    await db.exec(`insert into public.tasks (org_id, title, status, due_at) values ('${ORG_A}', 'not a lead task', 'open', ${ago(9)});`); // no lead: not part of the lead workload
    // Another organisation with its own data, which must never appear in Org A's numbers
    await lead({ org: ORG_B, source: "meta_ads", stage: "won", score: 90, temp: "HOT", category: "Other", location: "Delhi", created: 5, idle: 1, history: [["new", 5], ["won", 1]], acts: [["call", 1]] });
    await db.exec("set session_replication_role = origin;");
  }, 60000);
  afterAll(async () => { await db.close(); });

  it("pipeline overview: open and closed, stage and temperature, the unscored lead apart and a real 0 score kept as COLD", async () => {
    const p = (await report(OWNER, ORG_A)).pipeline;
    expect(p).toMatchObject({ total: 5, open: 3, closed: 2 });
    expect(p.by_stage).toEqual({ new: 1, qualified: 0, contacted: 0, interested: 1, negotiation: 1, won: 1, lost: 1 });
    expect(p.by_temperature).toEqual({ HOT: 1, WARM: 1, COLD: 2, other: 0, unscored: 1 });
  });

  it("source analysis: counts and stages per source, and the NULL source stays NULL (never manual)", async () => {
    const s: Json[] = (await report(OWNER, ORG_A)).sources;
    const by = (src: string | null) => s.find((x) => x.source === src);
    expect(s.map((x) => x.count)).toEqual([2, 2, 1].sort((a, b) => b - a));
    expect(by("manual")).toMatchObject({ count: 2, by_stage: { new: 1, won: 1, lost: 0 }, by_temperature: { HOT: 1, unscored: 1 } });
    expect(by("referral")).toMatchObject({ count: 2, by_stage: { interested: 1, negotiation: 1 }, by_temperature: { WARM: 1, COLD: 1 } });
    expect(by(null)).toMatchObject({ count: 1, by_stage: { lost: 1 } });
    expect(s.filter((x) => x.source === "manual")).toHaveLength(1);
  });

  it("conversion: cohort, won / lost / open, reached-stage funnel from the history, and outcomes by when they happened", async () => {
    const c = (await report(OWNER, ORG_A)).conversion;
    expect(c).toMatchObject({ cohort_total: 5, won: 1, lost: 1, open: 3, leads_with_history: 5, leads_without_history: 0 });
    // highest stage ever reached: L1 new, L2 won, L3 contacted (lost is not a step up), L4 interested, L5 negotiation
    expect(c.reached).toEqual({ new: 5, qualified: 4, contacted: 4, interested: 3, negotiation: 2, won: 1 });
    expect(c.outcomes_in_window).toEqual({ won: 1, lost: 1 });
  });

  it("date window: the cohort is leads CREATED in it; from is inclusive and to is exclusive; snapshots ignore the window", async () => {
    const r = await report(OWNER, ORG_A, ago(35));
    expect(r.conversion).toMatchObject({ cohort_total: 3, won: 1, lost: 1, open: 1 }); // L2, L3, L5 (L1 and L4 were created 40 days ago)
    expect(r.sources.map((x: Json) => x.count).reduce((a: number, b: number) => a + b, 0)).toBe(3);
    expect(r.pipeline.total).toBe(5);           // snapshot: unchanged
    expect(r.ageing.open_leads).toBe(3);
    expect(r.categories.groups.reduce((a: number, g: Json) => a + g.count, 0)).toBe(5);
    // exact boundary: a lead created exactly at `from` is in, exactly at `to` is out
    await db.exec(`set session_replication_role = replica;
      insert into public.retailers (id, org_id, business) values ('${id(1)}', '${ORG_B}', 'Edge');`);
    const rid = (await db.query<{ id: string }>(`select id from public.retailers where business = 'Edge'`)).rows[0].id;
    await db.exec(`insert into public.leads (id, org_id, retailer_id, created_at) values ('${id(2)}', '${ORG_B}', '${rid}', '2026-03-10T00:00:00Z'); set session_replication_role = origin;`);
    const inc = await report(OWNER_B, ORG_B, "'2026-03-10T00:00:00Z'", "'2026-03-11T00:00:00Z'");
    const exc = await report(OWNER_B, ORG_B, "'2026-03-09T00:00:00Z'", "'2026-03-10T00:00:00Z'");
    expect(inc.conversion.cohort_total).toBe(1);
    expect(exc.conversion.cohort_total).toBe(0);
  });

  it("ageing: stale uses the same last-activity rule and threshold, time in current stage comes from the stage history, no-interaction leads are counted", async () => {
    const a = (await report(OWNER, ORG_A)).ageing;
    expect(a).toMatchObject({ open_leads: 3, stale_days: 14, stale: 1, without_logged_interaction: 1 });
    expect(a.time_in_stage).toEqual({ d0_7: 1, d8_14: 0, d15_30: 1, d31_plus: 1, unknown: 0 }); // L5 1d, L4 20d, L1 40d
    expect(a.idle).toEqual({ d0_7: 2, d8_14: 0, d15_30: 1, d31_plus: 0 });
    expect(a.avg_days_in_stage.interested).toBeCloseTo(20, 0);
    expect(a.avg_days_in_stage.qualified).toBeNull();     // no open lead in that stage: unavailable, not 0
    expect((await report(OWNER, ORG_A, null, null, 30)).ageing.stale).toBe(0);
    expect((await report(OWNER, ORG_A, null, null, 1)).ageing.stale).toBe(3);
  });

  it("follow-up workload: only open and postponed lead tasks; overdue, undated and due-soon are separate", async () => {
    const t = (await report(OWNER, ORG_A)).ageing.tasks;
    expect(t).toMatchObject({ pending: 3, overdue: 1, no_due_date: 1, due_next_7_days: 1, oldest_overdue_days: 3 });
    expect(t.by_kind).toEqual({ stage: 1, stale: 1, manual: 1 });
  });

  it("sales activity: by type and distinct leads, windowed by when it happened, with a trend whose buckets add up", async () => {
    const all = (await report(OWNER, ORG_A)).activity;
    expect(all).toMatchObject({ total: 5, leads_touched: 3 });
    expect(all.by_type).toEqual({ call: 1, whatsapp: 1, email: 1, meeting: 0, note: 2, follow_up_outcome: 0 });
    const win = (await report(OWNER, ORG_A, ago(35))).activity;
    expect(win).toMatchObject({ total: 4, leads_touched: 3 });   // the email from 40 days ago drops out
    expect(win.by_type.email).toBe(0);
    for (const bucket of ["day", "week", "month"]) {
      const tr = (await report(OWNER, ORG_A, null, null, 14, bucket)).activity.trend as Json[];
      expect(tr.reduce((s, b) => s + b.total, 0), bucket).toBe(5);
      expect(tr.map((b) => b.bucket)).toEqual([...tr.map((b) => b.bucket)].sort());
    }
    const weeks = (await report(OWNER, ORG_A)).activity.trend as Json[];
    for (const b of weeks) expect(new Date(`${b.bucket}T00:00:00Z`).getUTCDay()).toBe(1); // weeks start on Monday
  });

  it("category and location: a blank/missing value is its own group, case and spacing do not split a group, stage and temperature are broken down", async () => {
    const r = await report(OWNER, ORG_A);
    const cat: Json[] = r.categories.groups;
    expect(cat[0]).toMatchObject({ key: "saree", count: 3 });
    expect(cat[0].label).toMatch(/^saree$/i);
    expect(cat[0].by_stage).toMatchObject({ new: 1, won: 1, lost: 1 });
    expect(cat.find((g) => g.key === null)).toMatchObject({ label: null, count: 1 });
    expect(cat.find((g) => g.key === "kurta")).toMatchObject({ count: 1, by_temperature: { COLD: 1 } });
    expect(r.categories.distinct).toBe(3);
    const loc: Json[] = r.locations.groups;
    expect(loc[0]).toMatchObject({ key: "pune", count: 3 });
    expect(loc.find((g) => g.key === "mumbai")).toMatchObject({ count: 1 });
    expect(loc.find((g) => g.key === null)).toMatchObject({ count: 1 });
  });

  it("tenant isolation: each organisation sees only its own rows; a non-member, a viewer and another org's owner are handled by membership", async () => {
    const b = await report(OWNER_B, ORG_B);
    expect(b.pipeline).toMatchObject({ total: 2 }); // its own lead plus the boundary lead created in the window test
    expect(b.sources.map((x: Json) => x.source)).toContain("meta_ads");
    expect((await report(OWNER, ORG_A)).sources.map((x: Json) => x.source)).not.toContain("meta_ads");
    const denied = await failure(OWNER_B, `select public.b2b_sales_report('${ORG_A}')`);
    expect(denied?.message).toMatch(/not a member/i);
    expect((await failure(OUTSIDER, `select public.b2b_sales_report('${ORG_A}')`))?.message).toMatch(/not a member/i);
    expect((await failure(OWNER, `select public.b2b_sales_report(null)`))?.message).toMatch(/not a member/i);
    expect((await report(VIEWER, ORG_A)).pipeline.total).toBe(5);   // every role may read reports
  });

  it("empty organisation: zeros and empty lists, and unavailable averages stay null (not 0)", async () => {
    const e = await report(OWNER_E, ORG_EMPTY);
    expect(e.pipeline).toMatchObject({ total: 0, open: 0, closed: 0 });
    expect(e.sources).toEqual([]);
    expect(e.conversion).toMatchObject({ cohort_total: 0, won: 0, lost: 0, leads_with_history: 0, leads_without_history: 0 });
    expect(e.ageing).toMatchObject({ open_leads: 0, stale: 0 });
    expect(e.ageing.avg_days_in_stage.new).toBeNull();
    expect(e.ageing.tasks).toMatchObject({ pending: 0, overdue: 0, oldest_overdue_days: null });
    expect(e.activity).toMatchObject({ total: 0, leads_touched: 0, trend: [] });
    expect(e.categories).toEqual({ groups: [], distinct: 0 });
  });

  it("a lead with no stage history has an unknown time in stage, and counts as having no history (never a guessed value)", async () => {
    await db.exec("set session_replication_role = replica;");
    const r = id(1), l = id(2);
    await db.exec(`insert into public.retailers (id, org_id, business) values ('${r}', '${ORG_EMPTY}', 'Legacy');
      insert into public.leads (id, org_id, retailer_id, stage) values ('${l}', '${ORG_EMPTY}', '${r}', 'contacted'); set session_replication_role = origin;`);
    const e = await report(OWNER_E, ORG_EMPTY);
    expect(e.ageing.time_in_stage.unknown).toBe(1);
    expect(e.ageing.time_in_stage).toMatchObject({ d0_7: 0, d8_14: 0, d15_30: 0, d31_plus: 0 });
    expect(e.conversion).toMatchObject({ cohort_total: 1, leads_with_history: 0, leads_without_history: 1 });
    expect(e.conversion.reached).toEqual({ new: 0, qualified: 0, contacted: 0, interested: 0, negotiation: 0, won: 0 });
  });

  it("rejects a bad bucket or threshold, and is not callable by anon", async () => {
    expect((await failure(OWNER, `select public.b2b_sales_report('${ORG_A}', null, null, 14, 'year')`))?.message).toMatch(/day, week or month/);
    expect((await failure(OWNER, `select public.b2b_sales_report('${ORG_A}', null, null, 0, 'week')`))?.message).toMatch(/at least 1 day/);
    await db.exec("set role anon");
    await expect(db.query(`select public.b2b_sales_report('${ORG_A}')`)).rejects.toThrow(/permission denied/i);
    await db.exec("reset role");
  });

  it("reads without writing anything: row counts are identical before and after a report", async () => {
    const count = async () => (await db.query<{ n: number }>(`select (select count(*) from public.leads) + (select count(*) from public.lead_stage_history) + (select count(*) from public.lead_activities) + (select count(*) from public.tasks) `)).rows[0].n;
    const before = await count();
    await report(OWNER, ORG_A);
    expect(await count()).toBe(before);
  });
});
