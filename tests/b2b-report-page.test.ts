/** B2B sales report page (B-6): server-rendered markup for a populated report, an empty organisation, a missing migration and the sample demo. */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SalesReport } from "@/lib/b2b-report";

const h = vi.hoisted(() => ({ live: true, report: null as unknown, notSet: false }));
vi.mock("@/lib/auth/access", async (orig) => ({ ...(await orig<typeof import("@/lib/auth/access")>()), isLiveOrg: async () => h.live }));
vi.mock("@/services/b2b-report", () => {
  class SalesReportNotSetUpError extends Error {}
  return { SalesReportNotSetUpError, liveSalesReport: async () => { if (h.notSet) throw new SalesReportNotSetUpError(); return h.report; } };
});
vi.mock("next/link", () => ({ default: ({ href, children, ...r }: { href: string; children: ReactNode }) => createElement("a", { href, ...r }, children) }));

const stage = { new: 0, qualified: 0, contacted: 0, interested: 0, negotiation: 0, won: 0, lost: 0 };
const temp = { HOT: 0, WARM: 0, COLD: 0, other: 0, unscored: 0 };
const type = { call: 0, whatsapp: 0, email: 0, meeting: 0, note: 0, follow_up_outcome: 0 };
const base = (): SalesReport => ({
  generated_at: "2026-11-18T10:00:00Z", window: { from: null, to: null, bucket: "week" },
  pipeline: { total: 0, open: 0, closed: 0, by_stage: { ...stage }, by_temperature: { ...temp } }, sources: [],
  conversion: { cohort_total: 0, won: 0, lost: 0, open: 0, leads_with_history: 0, leads_without_history: 0, reached: { new: 0, qualified: 0, contacted: 0, interested: 0, negotiation: 0, won: 0 }, outcomes_in_window: { won: 0, lost: 0 } },
  ageing: { open_leads: 0, stale_days: 14, stale: 0, without_logged_interaction: 0, time_in_stage: { d0_7: 0, d8_14: 0, d15_30: 0, d31_plus: 0, unknown: 0 }, idle: { d0_7: 0, d8_14: 0, d15_30: 0, d31_plus: 0 },
    avg_days_in_stage: { new: null, qualified: null, contacted: null, interested: null, negotiation: null }, tasks: { pending: 0, overdue: 0, no_due_date: 0, due_next_7_days: 0, oldest_overdue_days: null, by_kind: { stage: 0, stale: 0, manual: 0 } } },
  activity: { total: 0, leads_touched: 0, by_type: { ...type }, trend: [] }, categories: { groups: [], distinct: 0 }, locations: { groups: [], distinct: 0 },
});
const render = async (q: Record<string, string> = {}) => {
  const Page = (await import("@/app/(app)/b2b/report/page")).default;
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve(q) }));
};

describe("B2B sales report page", () => {
  beforeEach(() => { h.live = true; h.notSet = false; h.report = base(); });

  it("the sample demo shows an explanation, not invented numbers", async () => {
    h.live = false;
    expect(await render()).toMatch(/Reports use live organisation data/);
  });
  it("a missing migration is explained, not shown as zeros", async () => {
    h.notSet = true;
    const html = await render();
    expect(html).toMatch(/not set up yet/);
    expect(html).not.toMatch(/Total leads/);
  });
  it("an empty organisation shows an empty state", async () => {
    expect(await render()).toMatch(/No leads, activity or follow-ups yet/);
  });
  it("a zero denominator reads 'Not available', never 0% or 100%; NULL source reads Unknown; unscored is separate from cold", async () => {
    const r = base();
    r.pipeline = { total: 2, open: 2, closed: 0, by_stage: { ...stage, new: 1, interested: 1 }, by_temperature: { ...temp, unscored: 2 } };
    r.sources = [{ source: null, count: 2, by_stage: { ...stage, new: 1, interested: 1 }, by_temperature: { ...temp, unscored: 2 } }];
    r.conversion = { ...r.conversion, cohort_total: 2, open: 2 };
    h.report = r;
    const html = await render();
    expect(html).toMatch(/Win rate/);
    expect(html).toMatch(/Not available: no lead in this range has closed yet/);
    expect(html).not.toMatch(/>0%</);
    expect(html).toMatch(/Unknown/);
    expect(html).toMatch(/2 leads have no saved score/);
    expect(html).toMatch(/No stage history for this range/);
    expect(html).toMatch(/No interactions recorded in this range/);
  });
  it("a populated report shows its rates with the working, the activity disclaimer and the definitions", async () => {
    const r = base();
    r.pipeline = { total: 5, open: 3, closed: 2, by_stage: { ...stage, new: 1, interested: 1, negotiation: 1, won: 1, lost: 1 }, by_temperature: { ...temp, HOT: 1, WARM: 1, COLD: 2, unscored: 1 } };
    r.sources = [{ source: "referral", count: 4, by_stage: { ...stage, won: 3, lost: 1 }, by_temperature: { ...temp, HOT: 4 } }];
    r.conversion = { ...r.conversion, cohort_total: 4, won: 3, lost: 1, leads_with_history: 4, reached: { new: 4, qualified: 4, contacted: 4, interested: 3, negotiation: 3, won: 3 }, outcomes_in_window: { won: 3, lost: 1 } };
    r.activity = { total: 3, leads_touched: 2, by_type: { ...type, call: 2, note: 1 }, trend: [{ bucket: "2026-11-16", total: 3, by_type: { ...type, call: 2, note: 1 } }] };
    r.ageing.tasks = { pending: 3, overdue: 1, no_due_date: 1, due_next_7_days: 1, oldest_overdue_days: 3, by_kind: { stage: 1, stale: 1, manual: 1 } };
    h.report = r;
    const html = await render({ range: "30d" });
    expect(html).toMatch(/75%/);
    expect(html).toMatch(/3 won of 4 closed/);
    expect(html).toMatch(/Referral/);
    expect(html).toMatch(/not proof that Cheri &amp; Co\. sent anything/);
    expect(html).toMatch(/How these numbers are calculated/);
    expect(html).toMatch(/oldest 3 days/);
    expect(html).toMatch(/Last 30 days/);
  });
  it("an invalid custom range falls back to the default and is not sent anywhere", async () => {
    const r = base(); r.pipeline.total = 1; h.report = r;
    const html = await render({ range: "custom", from: "2026-02-30" });
    expect(html).toMatch(/real calendar dates/);
    expect(html).toMatch(/Showing the last 90 days instead/);
  });
});
