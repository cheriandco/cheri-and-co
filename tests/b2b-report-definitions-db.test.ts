/** B2B report definitions (Part B): migration 20261122000000_b2b_report_definitions.sql, run as real SQL in PGlite on top of the earlier migrations.
 *  One definition of "overdue" (UTC calendar date before today) and of a hot lead (HOT and still open), shared by SQL and src/lib/b2b-report.ts.
 *  Nothing here talks to a hosted project. Supabase's own pieces are stubbed exactly as in tests/b2b-report-db.test.ts. */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activeHotCount, taskWorkload } from "@/lib/b2b-report";
import type { PipelineStage } from "@/types";

const ORG = "aaaaaaaa-0000-0000-0000-000000000001";
const OTHER = "bbbbbbbb-0000-0000-0000-000000000002";
const OWNER = "11111111-0000-0000-0000-000000000001";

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
const BASE = ["20261101000000_foundation", "20261104000000_security_hardening", "20261113000000_product_description_image", "20261114000000_b2c_enquiries", "20261115000000_b2b_lead_integrity", "20261116000000_b2b_lead_tasks", "20261117000000_b2b_lead_activities", "20261118000000_b2b_sales_report"];
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- the report is arbitrary JSON, asserted field by field below

let db: PGlite;
let n = 0;
const uid = (k: number) => `${String(k).padStart(8, "0")}-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const report = async (org = ORG): Promise<Json> => {
  await db.exec(`select set_config('request.jwt.sub', '${OWNER}', false); set role authenticated;`);
  try { return (await db.query<{ r: Json }>(`select public.b2b_sales_report('${org}', null, null, 14, 'week') as r`)).rows[0].r; }
  finally { await db.exec("reset role; select set_config('request.jwt.sub', '', false);"); }
};

/** UTC midnight of today, computed by the database so the data and the function agree on what "today" is. */
const T0 = "(date_trunc('day', now() at time zone 'UTC') at time zone 'UTC')";

async function addLead(o: { org?: string; stage: PipelineStage; score: number | null; temp: string | null }): Promise<string> {
  const org = o.org ?? ORG, r = uid(1), l = uid(2);
  await db.exec(`
    insert into public.retailers (id, org_id, business) values ('${r}', '${org}', 'Shop ${n}');
    insert into public.leads (id, org_id, retailer_id, stage, score, temperature, source, last_activity_at)
      values ('${l}', '${org}', '${r}', '${o.stage}', ${o.score ?? "null"}, ${o.temp ? `'${o.temp}'` : "null"}, 'manual', now());`);
  return l;
}
const addTask = (lead: string, status: string, dueSql: string | null, org = ORG) =>
  db.exec(`insert into public.tasks (org_id, title, lead_id, status, due_at) values ('${org}', 'T${++n}', '${lead}', '${status}', ${dueSql ?? "null"});`);

let before: Json;
let after: Json;
let leadRows: { stage: PipelineStage; temperature: string | null; score: number | null }[];
let taskRows: { due_at: string | null }[];

beforeAll(async () => {
  db = new PGlite();
  await db.exec(stub);
  for (const m of BASE) await db.exec(file(m));
  await db.exec(`
    insert into auth.users (id, raw_user_meta_data) values ('${OWNER}', '{}');
    insert into public.organizations (id, name) values ('${ORG}', 'Org'), ('${OTHER}', 'Other');
    insert into public.memberships (org_id, user_id, role) values ('${ORG}', '${OWNER}', 'owner'), ('${OTHER}', '${OWNER}', 'owner');
    set session_replication_role = replica;`);

  // leads: two active HOT, and HOT leads that are won, lost or unscored, plus a WARM and a COLD one
  const a = await addLead({ stage: "negotiation", score: 90, temp: "HOT" });
  await addLead({ stage: "new", score: 81, temp: "HOT" });
  await addLead({ stage: "won", score: 95, temp: "HOT" });
  await addLead({ stage: "lost", score: 88, temp: "HOT" });
  await addLead({ stage: "contacted", score: null, temp: "HOT" });  // no score: unscored, never hot
  await addLead({ stage: "interested", score: 60, temp: "WARM" });
  await addLead({ stage: "won", score: 20, temp: "COLD" });         // a closed COLD lead: not counted as COLD either
  const o = await addLead({ org: OTHER, stage: "negotiation", score: 99, temp: "HOT" });

  // pending tasks, due dates built from today's UTC midnight (T0)
  await addTask(a, "open", `${T0} - interval '1 minute'`);                // previous UTC date, late: overdue
  await addTask(a, "postponed", `${T0} - interval '2 days 12 hours'`);    // three calendar days ago: overdue, the oldest
  await addTask(a, "open", `${T0}`);                                      // due today at 00:00 UTC: NOT overdue (the old instant rule said overdue)
  await addTask(a, "open", `${T0} + interval '23 hours 59 minutes'`);     // due later today: not overdue
  await addTask(a, "open", `${T0} + interval '1 day 12 hours'`);          // tomorrow
  await addTask(a, "open", `${T0} + interval '6 days'`);                  // today + 6: still "next 7 days"
  await addTask(a, "open", `${T0} + interval '7 days'`);                  // today + 7: not
  await addTask(a, "open", null);                                         // no due date: never overdue
  await addTask(a, "done", `${T0} - interval '4 days'`);                  // done: not pending
  await addTask(o, "open", `${T0} - interval '5 days'`, OTHER);           // another organisation: never counted
  await db.exec("set session_replication_role = origin;");

  before = await report();                       // what migration 20261118 reports
  await db.exec(file("20261122000000_b2b_report_definitions"));
  after = await report();                        // what the corrected function reports
  leadRows = (await db.query<{ stage: PipelineStage; temperature: string | null; score: number | null }>(`select stage, temperature, score from public.leads where org_id = '${ORG}'`)).rows;
  taskRows = (await db.query<{ due_at: string | null }>(`select due_at from public.tasks where org_id = '${ORG}' and lead_id is not null and status in ('open', 'postponed')`)).rows;
}, 120000);
afterAll(async () => { await db.close(); });

describe("migration 20261122: overdue is a UTC calendar date before today", () => {
  it("shows the problem first: the previous function counted due-today-at-midnight as overdue (an instant comparison)", () => {
    expect(before.ageing.tasks.overdue).toBe(3);
  });
  it("overdue: the previous UTC date counts, due today does not, future does not, no date does not", () => {
    expect(after.ageing.tasks.overdue).toBe(2); // yesterday 23:59 and three days ago; not today 00:00, today 23:59, tomorrow, +6, +7 or undated
  });
  it("the oldest overdue task is whole calendar days past due", () => {
    expect(after.ageing.tasks.oldest_overdue_days).toBe(3);
  });
  it("due-soon is today through today + 6, so overdue, due soon, and undated leave no gap", () => {
    const t = after.ageing.tasks;
    expect(t.due_next_7_days).toBe(4); // today 00:00, today 23:59, tomorrow, +6 (not +7)
    expect(t.no_due_date).toBe(1);
    expect(t.pending).toBe(8);         // the done task and the other organisation's task are not part of it
    expect(t.overdue + t.due_next_7_days + t.no_due_date + 1).toBe(t.pending); // the one left is the task due in 7 days
  });
  it("SQL and the TypeScript helper agree on every task number", () => {
    const ts = taskWorkload(taskRows.map((r) => ({ dueAt: r.due_at === null ? null : new Date(r.due_at).toISOString() })), new Date());
    const t = after.ageing.tasks;
    expect({ pending: t.pending, overdue: t.overdue, noDueDate: t.no_due_date, dueNext7Days: t.due_next_7_days, oldestOverdueDays: t.oldest_overdue_days })
      .toEqual({ pending: ts.pending, overdue: ts.overdue, noDueDate: ts.noDueDate, dueNext7Days: ts.dueNext7Days, oldestOverdueDays: ts.oldestOverdueDays });
  });
});

describe("migration 20261122: a hot lead is HOT and still open", () => {
  it("shows the problem first: the previous function counted won and lost HOT leads", () => {
    expect(before.pipeline.by_temperature.HOT).toBe(4); // negotiation, new, won, lost
  });
  it("active hot leads: won and lost are excluded, an unscored lead is never hot, active HOT leads are included", () => {
    expect(after.pipeline.by_temperature).toMatchObject({ HOT: 2, WARM: 1, COLD: 0, unscored: 1 });
  });
  it("a closed lead has no temperature class: the five classes add up to the OPEN leads only", () => {
    const p = after.pipeline, t = p.by_temperature;
    expect(t.HOT + t.WARM + t.COLD + t.other + t.unscored).toBe(p.open);
  });
  it("stage counts, totals and closed counts still include every lead", () => {
    expect(after.pipeline).toMatchObject({ total: 7, open: 4, closed: 3 });
    expect(after.pipeline.by_stage).toMatchObject({ won: 2, lost: 1 });
  });
  it("source and category groups apply the same rule", () => {
    const manual = after.sources.find((s: Json) => s.source === "manual");
    expect(manual.by_temperature).toMatchObject({ HOT: 2, WARM: 1, COLD: 0, unscored: 1 });
  });
  it("SQL and the TypeScript helper agree on the active hot lead count", () => {
    expect(after.pipeline.by_temperature.HOT).toBe(activeHotCount(leadRows));
    expect(activeHotCount(leadRows)).toBe(2);
  });
});

describe("migration 20261122: scope and safety", () => {
  it("another organisation's data is never counted", async () => {
    const other = await report(OTHER);
    expect(other.pipeline.by_temperature.HOT).toBe(1);
    expect(other.ageing.tasks).toMatchObject({ pending: 1, overdue: 1 });
    expect(after.pipeline.total).toBe(7);
  });
  it("a caller who is not a member is still refused", async () => {
    await db.exec(`select set_config('request.jwt.sub', '99999999-0000-0000-0000-000000000009', false); set role authenticated;`);
    try { await expect(db.query(`select public.b2b_sales_report('${ORG}', null, null, 14, 'week')`)).rejects.toMatchObject({ code: "42501" }); }
    finally { await db.exec("reset role; select set_config('request.jwt.sub', '', false);"); }
  });
  it("it changes no table or column: only the function is replaced, and grants are unchanged", async () => {
    const sql = file("20261122000000_b2b_report_definitions");
    expect(sql).not.toMatch(/\b(create|alter|drop)\s+table\b|\badd\s+column\b|\bcreate\s+(unique\s+)?index\b|\bcreate\s+policy\b|\bdisable\s+row\b/i);
    const acl = await db.query<{ anon: boolean; authed: boolean }>(
      `select has_function_privilege('anon', 'public.b2b_sales_report(uuid, timestamptz, timestamptz, integer, text)', 'execute') as anon,
              has_function_privilege('authenticated', 'public.b2b_sales_report(uuid, timestamptz, timestamptz, integer, text)', 'execute') as authed`);
    expect(acl.rows[0]).toEqual({ anon: false, authed: true });
  });
  it("the historical migration 20261118 is not edited by this work", () => {
    expect(file("20261118000000_b2b_sales_report")).toContain("'overdue', count(*) filter (where t.due_at < v_now)");
  });
});
