/** B2B sales report (B-6): the pure rules (rates and their denominators, the date window), then the service and HTTP API against a fake client whose rpc stands in
 *  for the database function. The function's own SQL is proven against known data in b2b-report-db.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeHotCount, taskWorkload, describeWindow, funnelSteps, hasAnyData, parseDay, rate, rateText, readWindow, sourceConversion, sparse, winRate, wonShareOfCohort, type SalesReport, type SourceGroup } from "@/lib/b2b-report";

const NOW = new Date("2026-11-18T15:30:00Z");

describe("rates: a zero denominator is 'not available', never 0% or 100%", () => {
  it("rounds to one decimal and keeps the working", () => {
    expect(rate(1, 3)).toEqual({ numerator: 1, denominator: 3, value: 33.3 });
    expect(rate(2, 3).value).toBe(66.7);
    expect(rate(5, 5).value).toBe(100);
    expect(rate(0, 7).value).toBe(0);                  // a real zero stays zero
  });
  it("returns null when there is nothing to divide by", () => {
    expect(rate(0, 0).value).toBeNull();
    expect(rate(3, 0).value).toBeNull();
    expect(rateText(rate(0, 0))).toMatch(/not available/i);
    expect(rateText(rate(3, 4))).toBe("75% (3 of 4)");
    expect(winRate(0, 0).value).toBeNull();            // no closed leads: no win rate
    expect(wonShareOfCohort(0, 0).value).toBeNull();
  });
  it("win rate = won / (won + lost); open leads are not in it", () => {
    expect(winRate(3, 1)).toEqual({ numerator: 3, denominator: 4, value: 75 });
    expect(winRate(0, 4).value).toBe(0);
    expect(winRate(4, 0).value).toBe(100);
  });
  it("stage-to-stage steps divide by the leads that reached the earlier stage and are null where nobody did", () => {
    const steps = funnelSteps({ new: 10, qualified: 8, contacted: 4, interested: 0, negotiation: 0, won: 0 });
    expect(steps.map((s) => `${s.from}>${s.to}`)).toEqual(["new>qualified", "qualified>contacted", "contacted>interested", "interested>negotiation", "negotiation>won"]);
    expect(steps[0].rate).toEqual({ numerator: 8, denominator: 10, value: 80 });
    expect(steps[1].rate.value).toBe(50);
    expect(steps[2].rate.value).toBe(0);               // 4 reached contacted, none went on: a real 0%
    expect(steps[3].rate.value).toBeNull();            // nobody reached interested: not available
  });
  it("source conversion: open leads are derived, a source with nothing closed has no win rate, and a small closed sample is flagged", () => {
    const stage = { new: 1, qualified: 0, contacted: 0, interested: 1, negotiation: 0, won: 0, lost: 0 };
    const temp = { HOT: 0, WARM: 0, COLD: 0, other: 0, unscored: 2 };
    const g: SourceGroup = { source: null, count: 2, by_stage: stage, by_temperature: temp };
    expect(sourceConversion(g)).toMatchObject({ won: 0, lost: 0, open: 2 });
    expect(sourceConversion(g).winRate.value).toBeNull();
    const g2: SourceGroup = { source: "referral", count: 9, by_stage: { ...stage, new: 2, interested: 2, won: 3, lost: 2 }, by_temperature: temp };
    expect(sourceConversion(g2)).toMatchObject({ won: 3, lost: 2, open: 4 });
    expect(sourceConversion(g2).winRate.value).toBe(60);
    expect(sparse(2, 2)).toBe(true);
    expect(sparse(3, 2)).toBe(false);
  });
});

describe("the date window", () => {
  it("parses only real calendar dates", () => {
    expect(parseDay("2026-02-28")?.toISOString()).toBe("2026-02-28T00:00:00.000Z");
    for (const bad of ["2026-02-30", "2026-13-01", "26-1-1", "2026/01/01", "", undefined, "2026-01-01T00:00:00Z"]) expect(parseDay(bad as string), String(bad)).toBeNull();
  });
  it("defaults to the last 90 days: from the start of the UTC day 89 days ago, with no end", () => {
    const w = readWindow({}, NOW);
    expect(w).toMatchObject({ preset: "90d", from: "2026-08-21T00:00:00.000Z", to: null, bucket: "week" });
    expect(w.invalid).toBeUndefined();
  });
  it("presets: 30 days is today and the 29 days before it; all time has no bounds", () => {
    expect(readWindow({ range: "30d" }, NOW)).toMatchObject({ preset: "30d", from: "2026-10-20T00:00:00.000Z", to: null, bucket: "day" });
    expect(readWindow({ range: "365d" }, NOW)).toMatchObject({ preset: "365d", bucket: "month" });
    expect(readWindow({ range: "all" }, NOW)).toEqual({ preset: "all", from: null, to: null, bucket: "month" });
  });
  it("a custom range includes its last day: 'to' becomes the next midnight, which the database treats as exclusive", () => {
    const w = readWindow({ range: "custom", from: "2026-11-01", to: "2026-11-10" }, NOW);
    expect(w).toMatchObject({ preset: "custom", from: "2026-11-01T00:00:00.000Z", to: "2026-11-11T00:00:00.000Z", bucket: "day" });
    expect(describeWindow(w)).toBe("2026-11-01 to 2026-11-10");
    expect(readWindow({ range: "custom", from: "2026-11-01", to: "2026-11-01" }, NOW).to).toBe("2026-11-02T00:00:00.000Z"); // a single day is one full day
    expect(readWindow({ range: "custom", from: "2026-11-01" }, NOW)).toMatchObject({ from: "2026-11-01T00:00:00.000Z", to: null });
    expect(readWindow({ range: "custom", to: "2026-11-01" }, NOW)).toMatchObject({ from: null, to: "2026-11-02T00:00:00.000Z" });
    expect(readWindow({ from: "2026-11-01", to: "2026-11-10" }, NOW).preset).toBe("custom"); // dates alone imply custom
  });
  it("a bad custom range is reported and falls back to the default; it never reaches the database as garbage", () => {
    for (const q of [{ range: "custom", from: "2026-02-30" }, { range: "custom", from: "2026-11-10", to: "2026-11-01" }, { range: "custom" }, { from: "nope" }]) {
      const w = readWindow(q, NOW);
      expect(w.invalid, JSON.stringify(q)).toBeTruthy();
      expect(w.preset).toBe("90d");
    }
  });
  it("the bucket follows the span unless chosen, and an invalid choice is ignored", () => {
    expect(readWindow({ range: "30d", bucket: "month" }, NOW).bucket).toBe("month");
    expect(readWindow({ range: "30d", bucket: "year" }, NOW).bucket).toBe("day");
  });
  it("describes open-ended windows in words", () => {
    expect(describeWindow(readWindow({ range: "all" }, NOW))).toBe("All time");
    expect(describeWindow(readWindow({ range: "30d" }, NOW))).toBe("From 2026-10-20 to today");
  });
});

/* ---------- service and API (fake client) ---------- */
const ORG = "11111111-1111-4111-8111-111111111111";
const h = vi.hoisted(() => ({ role: "staff" as string | null, demo: false, rpc: null as null | ((args: Record<string, unknown>) => { data: unknown; error: unknown }), calls: [] as { fn: string; args: Record<string, unknown> }[], fromTables: [] as string[] }));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "u1@test.invalid" } }, error: null }) },
    from: (table: string) => {
      h.fromTables.push(table);
      const rows = table === "memberships" && h.role ? [{ user_id: "u1", org_id: ORG, role: h.role, organizations: { is_demo: h.demo } }] : [];
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "in", "order", "limit", "range"]) q[m] = () => q;
      q.single = q.maybeSingle = () => ({ ...q, then: (r: (v: unknown) => void) => r({ data: rows[0] ?? null, error: null }) });
      q.then = (r: (v: unknown) => void) => r({ data: rows, error: null });
      return q;
    },
    rpc: async (fn: string, args: Record<string, unknown>) => { h.calls.push({ fn, args }); return h.rpc ? h.rpc(args) : { data: null, error: { code: "PGRST202", message: "function not found" } }; },
  }),
}));

const stage = { new: 0, qualified: 0, contacted: 0, interested: 0, negotiation: 0, won: 0, lost: 0 };
const temp = { HOT: 0, WARM: 0, COLD: 0, other: 0, unscored: 0 };
const type = { call: 0, whatsapp: 0, email: 0, meeting: 0, note: 0, follow_up_outcome: 0 };
const empty = (): SalesReport => ({
  generated_at: NOW.toISOString(), window: { from: null, to: null, bucket: "week" },
  pipeline: { total: 0, open: 0, closed: 0, by_stage: { ...stage }, by_temperature: { ...temp } }, sources: [],
  conversion: { cohort_total: 0, won: 0, lost: 0, open: 0, leads_with_history: 0, leads_without_history: 0, reached: { new: 0, qualified: 0, contacted: 0, interested: 0, negotiation: 0, won: 0 }, outcomes_in_window: { won: 0, lost: 0 } },
  ageing: { open_leads: 0, stale_days: 14, stale: 0, without_logged_interaction: 0, time_in_stage: { d0_7: 0, d8_14: 0, d15_30: 0, d31_plus: 0, unknown: 0 }, idle: { d0_7: 0, d8_14: 0, d15_30: 0, d31_plus: 0 },
    avg_days_in_stage: { new: null, qualified: null, contacted: null, interested: null, negotiation: null }, tasks: { pending: 0, overdue: 0, no_due_date: 0, due_next_7_days: 0, oldest_overdue_days: null, by_kind: { stage: 0, stale: 0, manual: 0 } } },
  activity: { total: 0, leads_touched: 0, by_type: { ...type }, trend: [] }, categories: { groups: [], distinct: 0 }, locations: { groups: [], distinct: 0 },
});
const hdr = { host: "app.test", origin: "https://app.test" };
const get = async (qs = "") => (await import("@/app/api/b2b/report/route")).GET(new Request(`https://app.test/api/b2b/report${qs}`, { headers: hdr }));

describe("B-6 sales report: service and API", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_MODE", "required"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test");
    h.role = "staff"; h.demo = false; h.calls.length = 0; h.fromTables.length = 0; h.rpc = () => ({ data: empty(), error: null });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("makes exactly one database call, with the organisation from the session, the window, the 14-day stale rule and the bucket", async () => {
    const res = await get("?range=custom&from=2026-11-01&to=2026-11-10&bucket=day");
    expect(res.status).toBe(200);
    expect(h.calls).toEqual([{ fn: "b2b_sales_report", args: { p_org_id: ORG, p_from: "2026-11-01T00:00:00.000Z", p_to: "2026-11-11T00:00:00.000Z", p_stale_days: 14, p_bucket: "day" } }]);
    expect(h.fromTables.filter((t) => t !== "memberships")).toEqual([]);   // no table is read by the app: nothing is fetched row by row
    const body = await res.json();
    expect(body.window).toMatchObject({ preset: "custom", bucket: "day" });
    expect(hasAnyData(body.report)).toBe(false);
  });
  it("the organisation cannot be chosen by the caller: an org parameter is ignored", async () => {
    await get("?org_id=22222222-2222-4222-8222-222222222222&orgId=22222222-2222-4222-8222-222222222222");
    expect(h.calls[0].args.p_org_id).toBe(ORG);
  });
  it("every role that can read data can read the report, including a viewer", async () => {
    for (const role of ["owner", "admin", "approver", "staff", "viewer"]) { h.role = role; expect((await get()).status, role).toBe(200); }
  });
  it("a bad date range is a 400 and the database is not called", async () => {
    const res = await get("?range=custom&from=2026-02-30");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/calendar dates/);
    expect(h.calls).toHaveLength(0);
  });
  it("the sample demo has no report (404) and calls nothing", async () => {
    h.demo = true;
    expect((await get()).status).toBe(404);
    expect(h.calls).toHaveLength(0);
  });
  it("an organisation without membership is refused", async () => {
    h.role = null;
    expect((await get()).status).toBeGreaterThanOrEqual(400);
    expect(h.calls).toHaveLength(0);
  });
  it("a missing migration (function, table or column) is a 503 that says so, not a 500", async () => {
    for (const error of [{ code: "PGRST202", message: "Could not find the function" }, { code: "42883", message: "function does not exist" }, { code: "42P01", message: 'relation "public.lead_activities" does not exist' }, { code: "42703", message: "column t.lead_id does not exist" }]) {
      h.rpc = () => ({ data: null, error });
      const res = await get();
      expect(res.status, error.code).toBe(503);
      expect((await res.json()).error).toMatch(/not set up yet/i);
    }
  });
  it("a membership failure raised by the database function is not reported as a missing migration", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.rpc = () => ({ data: null, error: { code: "42501", message: "You are not a member of this organisation." } });
    expect((await get()).status).toBe(403);   // refused as a permission problem, not a missing migration
  });
  it("the report is returned as the database produced it", async () => {
    const r = empty(); r.pipeline.total = 7; r.sources = [{ source: null, count: 7, by_stage: { ...stage, new: 7 }, by_temperature: { ...temp, unscored: 7 } }];
    h.rpc = () => ({ data: r, error: null });
    const body = await (await get()).json();
    expect(body.report.sources[0].source).toBeNull();          // NULL stays NULL through the API
    expect(hasAnyData(body.report)).toBe(true);
  });
});

describe("the agreed definitions as pure rules (the SQL is corrected separately, by an approved migration)", () => {
  const now = new Date("2026-11-18T15:30:00Z");
  it("overdue is a UTC DATE before today: due earlier today is NOT overdue, yesterday at any hour is, no date never is", () => {
    const w = taskWorkload([
      { dueAt: "2026-11-18T00:00:00Z" },   // earlier today: an instant comparison (the SQL today) calls this overdue; the application rule does not
      { dueAt: "2026-11-18T23:59:00Z" },   // later today
      { dueAt: "2026-11-17T23:59:00Z" },   // yesterday, late: overdue
      { dueAt: "2026-11-15T12:00:00Z" },   // three days ago
      { dueAt: null },
    ], now);
    expect(w).toEqual({ pending: 5, overdue: 2, noDueDate: 1, dueNext7Days: 2, oldestOverdueDays: 3 });
  });
  it("the same task is overdue or not by its date only, never by the time of day it was created for", () => {
    for (const t of ["T00:00:00Z", "T12:00:00Z", "T17:00:00Z", "T23:59:59Z"]) {
      expect(taskWorkload([{ dueAt: `2026-11-17${t}` }], now).overdue, t).toBe(1);
      expect(taskWorkload([{ dueAt: `2026-11-18${t}` }], now).overdue, t).toBe(0);
    }
  });
  it("nothing pending gives zeroes and no oldest day, not 0", () => {
    expect(taskWorkload([], now)).toEqual({ pending: 0, overdue: 0, noDueDate: 0, dueNext7Days: 0, oldestOverdueDays: null });
  });
  it("an active hot lead is scored, HOT, and not won or lost; an unscored lead is never hot", () => {
    const leads = [
      { stage: "negotiation" as const, temperature: "HOT", score: 90 },
      { stage: "won" as const, temperature: "HOT", score: 95 },
      { stage: "lost" as const, temperature: "HOT", score: 88 },
      { stage: "new" as const, temperature: "HOT", score: null },
      { stage: "interested" as const, temperature: "WARM", score: 60 },
      { stage: "contacted" as const, temperature: "HOT", score: 81 },
    ];
    expect(activeHotCount(leads)).toBe(2);
    expect(activeHotCount([])).toBe(0);
  });
});
