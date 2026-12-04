/** Regression tests for the cross-agent audit fixes: F-1 (one overdue rule), F-4 (follow-up wording and duplicate suggestions),
 *  D-1 (live KPI row and report sections), D-2 (pending and hot-lead definitions), P-1 (write permission parity).
 *  Pure logic and server-rendered markup only; no database. */
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

import { daysUntilDue, isOverdue } from "@/lib/overdue";
import { followUpChangeText, isHotLead, isOpenLead, isPendingTask } from "@/lib/task-rules";
import { buildSuggestions, followUpFor } from "@/lib/agent-logic";
import { followUpText } from "@/lib/b2b-lead-ui";
import { b2cReportSection, liveKpis, operationsReportSection, taskFigures } from "@/lib/live-overview";
import { LiveKpiRow } from "@/components/live-kpi-row";
import { TaskList } from "@/components/interactive";
import { can, writePermission, ROLES } from "@/lib/auth/roles";
import type { Approval, Retailer, Task } from "@/types";
import type { B2cEnquirySummary } from "@/lib/b2c-summary";

const NOW = new Date("2026-12-02T10:00:00Z");
const task = (o: Partial<Task> = {}): Task => ({ id: "t1", title: "Call", source: "Manual", due: "x", priority: "medium", assignee: "A", status: "open", href: "/tasks", dueAt: "2026-12-01T17:00:00Z", ...o } as Task);
const retailer = (o: Partial<Retailer> = {}): Retailer => ({ id: "r1", business: "Shop", location: "", category: "", score: 80, temperature: "HOT", status: "", lastActivity: "", contact: "Asha", email: "", phone: "", instagram: "", website: "", mapsUrl: "", stage: "new", ...o } as Retailer);

describe("F-1 the one overdue rule", () => {
  it("is date based (UTC): yesterday is overdue, today is not, null never is", () => {
    expect(isOverdue("2026-12-01T23:59:59Z", NOW)).toBe(true);
    expect(isOverdue("2026-12-02T00:00:00Z", NOW)).toBe(false);
    expect(isOverdue("2026-12-02T09:00:00Z", NOW)).toBe(false); // earlier today: same date, not overdue
    expect(isOverdue("2026-12-03T00:00:00Z", NOW)).toBe(false);
    expect(isOverdue(null, NOW)).toBe(false);
    expect(isOverdue(undefined, NOW)).toBe(false);
    expect(isOverdue("not a date", NOW)).toBe(false);
  });
  it("counts whole UTC days and agrees with isOverdue", () => {
    expect(daysUntilDue("2026-12-05T01:00:00Z", NOW)).toBe(3);
    expect(daysUntilDue("2026-12-02T23:00:00Z", NOW)).toBe(0);
    expect(daysUntilDue("2026-11-30T00:00:00Z", NOW)).toBe(-2);
    expect(daysUntilDue(null, NOW)).toBeNull();
    for (const d of ["2026-11-30T00:00:00Z", "2026-12-02T00:00:00Z", "2026-12-09T00:00:00Z"]) expect(isOverdue(d, NOW)).toBe((daysUntilDue(d, NOW) as number) < 0);
  });
  it("the B2B follow-up text uses the same rule", () => {
    expect(followUpText(2, "2026-12-01T17:00:00Z", NOW)).toBe("2 pending · overdue");
    expect(followUpText(2, "2026-12-02T01:00:00Z", NOW)).toBe("2 pending · due today");
    expect(followUpText(1, "2026-12-04T17:00:00Z", NOW)).toBe("1 pending · due in 2d");
    expect(followUpText(0, null, NOW)).toBe("");
  });
  it("the Tasks page marks only pending, past-due tasks as overdue", () => {
    const out = (ts: Task[]) => renderToStaticMarkup(createElement(TaskList, { initial: ts, live: true }));
    const count = (h: string) => (h.match(/data-testid="task-overdue"/g) ?? []).length;
    expect(count(out([task()]))).toBe(1);
    expect(count(out([task({ status: "postponed" })]))).toBe(1); // postponed is still pending
    expect(count(out([task({ status: "done" })]))).toBe(0);
    expect(count(out([task({ dueAt: null })]))).toBe(0);
    expect(count(out([task({ dueAt: "2999-01-01T00:00:00Z" })]))).toBe(0);
  });
});

describe("D-2 pending and hot-lead definitions", () => {
  it("pending is open or postponed, never done", () => {
    expect(isPendingTask({ status: "open" })).toBe(true);
    expect(isPendingTask({ status: "postponed" })).toBe(true);
    expect(isPendingTask({ status: "done" })).toBe(false);
  });
  it("a won or lost retailer is not a hot lead, whatever its temperature", () => {
    expect(isHotLead({ stage: "new", temperature: "HOT" })).toBe(true);
    expect(isHotLead({ stage: "won", temperature: "HOT" })).toBe(false);
    expect(isHotLead({ stage: "lost", temperature: "HOT" })).toBe(false);
    expect(isHotLead({ stage: "new", temperature: "COLD" })).toBe(false);
    expect(isOpenLead({ stage: "won" })).toBe(false);
  });
  it("the KPI row and Operations section count postponed tasks as pending and exclude won leads from hot", () => {
    const tasks = [task(), task({ id: "t2", status: "postponed" }), task({ id: "t3", status: "done" })];
    const retailers = [retailer(), retailer({ id: "r2", stage: "won" })];
    const input = { tasks, approvals: [] as Approval[], retailers, enquiries: null, awaitingHandoff: 0, customers: 0, now: NOW };
    expect(taskFigures(tasks, NOW)).toEqual({ pending: 2, overdue: 2 });
    const kpi = (id: string) => liveKpis(input).find((k) => k.id === id)!;
    expect(kpi("tasks").value).toBe(2);
    expect(kpi("hot").value).toBe(1);
    const ops = operationsReportSection(input).metrics;
    expect(ops.find((m) => m.label === "Pending tasks")?.value).toBe("2");
    expect(ops.find((m) => m.label === "Hot leads")?.value).toBe("1");
  });
});

describe("F-4 follow-up wording and duplicate suggestions", () => {
  it('"Not recorded" and "to be confirmed" contacts read as "the owner"', () => {
    expect(followUpFor(retailer({ contact: "Not recorded" })).title).toContain("the owner");
    expect(followUpFor(retailer({ contact: " not recorded " })).title).toContain("the owner");
    expect(followUpFor(retailer({ contact: "To be confirmed" })).title).toContain("the owner");
    expect(followUpFor(retailer({ contact: "Asha" })).title).toContain("Asha");
    expect(followUpFor(retailer({ contact: "Asha" })).title).not.toContain("Not recorded");
  });
  const base = { deals: [], approvals: [] as Approval[], amazon: [] };
  it("no hot-lead suggestion when a pending task already points at the retailer, but a done task does not suppress it", () => {
    const r = retailer();
    const pointing = task({ href: `/retailers/${r.id}` });
    const hot = (s: ReturnType<typeof buildSuggestions>) => s.filter((x) => /retailers\/r1|Shop/i.test(`${x.key}${x.title}${x.href ?? ""}`));
    expect(hot(buildSuggestions({ ...base, tasks: [pointing], retailers: [r] }))).toHaveLength(0);
    expect(hot(buildSuggestions({ ...base, tasks: [{ ...pointing, status: "postponed" }], retailers: [r] }))).toHaveLength(0);
    expect(hot(buildSuggestions({ ...base, tasks: [{ ...pointing, status: "done" }], retailers: [r] })).length).toBeGreaterThan(0);
    expect(hot(buildSuggestions({ ...base, tasks: [], retailers: [r] })).length).toBeGreaterThan(0);
  });
  it("a won hot retailer gets no follow-up suggestion", () => {
    const s = buildSuggestions({ ...base, tasks: [], retailers: [retailer({ stage: "won" })] });
    expect(s.filter((x) => /Shop/.test(x.title))).toHaveLength(0);
  });
});

describe("P-1 the generic write routes need the same permission as the dedicated ones", () => {
  it("maps each resource to the permission that guards its write", () => {
    expect(writePermission("tasks")).toBe("tasks:write");
    expect(writePermission("products")).toBe("products:write");
    expect(writePermission("orders")).toBe("orders:write");
    for (const r of ["customers", "retailers", "deals", "leads", "anything-else"]) expect(writePermission(r)).toBe("pipeline:write");
  });
  it("a viewer can write nothing; writers can write everything mapped", () => {
    for (const r of ["tasks", "products", "orders", "customers", "retailers"]) {
      expect(can("viewer", writePermission(r))).toBe(false);
      expect(can("staff", writePermission(r)) || r === "products").toBe(true);
    }
    expect(ROLES).toContain("viewer");
  });
});

describe("F-2 follow-up history wording is one function", () => {
  it("says the same thing wherever a follow-up changes", () => {
    expect(followUpChangeText({ status: "done" })).toBe("Completed the follow-up");
    expect(followUpChangeText({ status: "open" })).toBe("Marked the follow-up open");
    expect(followUpChangeText({ status: "postponed", dueDate: "2026-12-09" })).toBe("Marked the follow-up postponed (now due 2026-12-09)");
    expect(followUpChangeText({ dueDate: "2026-12-09" })).toBe("Updated the follow-up (now due 2026-12-09)");
    expect(followUpChangeText({})).toBe("Updated the follow-up");
  });
});

describe("D-1 live KPI row and report sections", () => {
  const ready: B2cEnquirySummary = {
    state: "ready", total: 5, needingAction: 3, awaitingApproval: 2, capped: false,
    byStatus: { new: 1, draft_ready: 1, awaiting_approval: 2, approved: 0, replied: 1, closed: 0 },
    followUps: { open: 3, overdue: 1 }, readyToBuy: { count: 2 },
  } as unknown as B2cEnquirySummary;
  const empty = { state: "empty" } as unknown as B2cEnquirySummary;
  const unavailable = { state: "unavailable" } as unknown as B2cEnquirySummary;
  const notSetUp = { state: "not_set_up" } as unknown as B2cEnquirySummary;
  const input = (e: B2cEnquirySummary | null, extra: Partial<Parameters<typeof liveKpis>[0]> = {}) => ({ tasks: [], approvals: [] as Approval[], retailers: [], enquiries: e, awaitingHandoff: 1, customers: 7, now: NOW, ...extra });

  it("shows the real counts with a second fact each", () => {
    const k = liveKpis(input(ready, { tasks: [task(), task({ id: "t2", dueAt: "2999-01-01T00:00:00Z" })], approvals: [{ status: "pending" } as Approval] }));
    const by = Object.fromEntries(k.map((x) => [x.id, x]));
    expect(by.approvals.value).toBe(1);
    expect(by.tasks).toMatchObject({ value: 2, note: "1 overdue" });
    expect(by.enquiries).toMatchObject({ value: 3, note: "2 replies awaiting approval" });
    expect(by.handoff.value).toBe(1);
    expect(by.customers.value).toBe(7);
  });
  it("a figure that cannot be read is null, never 0", () => {
    const by = (e: B2cEnquirySummary | null) => liveKpis(input(e, { awaitingHandoff: null, customers: null })).reduce<Record<string, ReturnType<typeof liveKpis>[number]>>((a, x) => ({ ...a, [x.id]: x }), {});
    expect(by(unavailable).enquiries.value).toBeNull();
    expect(by(notSetUp).enquiries.value).toBeNull();
    expect(by(null).enquiries.value).toBeNull();
    expect(by(empty).enquiries.value).toBe(0);
    expect(by(ready).handoff.value).toBeNull();
    expect(by(ready).customers.value).toBeNull();
  });
  it("renders a dash for null and the number otherwise, with no trend or comparison", () => {
    const h = renderToStaticMarkup(createElement(LiveKpiRow, { kpis: liveKpis(input(unavailable, { customers: null })) }));
    expect(h).toContain('data-testid="live-kpis"');
    expect(h).toMatch(/data-testid="kpi-customers-value">–</);
    expect(h).toMatch(/data-testid="kpi-approvals-value">0</);
    expect(h).not.toMatch(/svg|spark|%/i);
    expect(renderToStaticMarkup(createElement(LiveKpiRow, { kpis: [] }))).toBe("");
  });
  it("the B2C section reports each state honestly and has no chart series", () => {
    const r = b2cReportSection(ready);
    expect(r.id).toBe("b2c");
    expect(r.series).toEqual([]);
    const v = (l: string) => r.metrics.find((m) => m.label === l)?.value;
    expect(v("Enquiries logged")).toBe("5");
    expect(v("Need a person")).toBe("3");
    expect(v("Awaiting approval")).toBe("2");
    expect(v("Replied (recorded by a person)")).toBe("1");
    expect(v("Ready to buy, still waiting")).toBe("2");
    expect(v("Follow-ups overdue")).toBe("1");
    expect(b2cReportSection(unavailable).metrics).toEqual([]);
    expect(b2cReportSection(notSetUp).note).toMatch(/not set up/i);
    expect(b2cReportSection(empty).metrics[0]).toMatchObject({ label: "Enquiries logged", value: "0" });
    expect(b2cReportSection(null).metrics).toEqual([]);
    const capped = b2cReportSection({ ...(ready as object), capped: true } as unknown as B2cEnquirySummary);
    expect(capped.metrics[0].value).toBe("At least 5");
    expect(capped.note).toMatch(/first 500/);
  });
  it("the Operations section counts pending, overdue and shows a dash for unreadable figures", () => {
    const s = operationsReportSection(input(null, { tasks: [task(), task({ id: "t2", status: "done" })], customers: null }));
    const v = (l: string) => s.metrics.find((m) => m.label === l)?.value;
    expect(s.series).toEqual([]);
    expect(v("Pending tasks")).toBe("1");
    expect(v("Overdue tasks")).toBe("1");
    expect(v("Customers")).toBe("–");
  });
});
