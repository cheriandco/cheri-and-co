/** Stage 3: the demo dashboard range maths and the sample data quality rules (dates, counts, thread messages, references). */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: () => undefined }) }));
vi.stubEnv("NODE_ENV", "production");

import { getConversations, getCustomers, getDashboardSummary, getOrchestratorBrief, getReports, getRetailers, getSuggestions, getTasks } from "@/services";
import { rangeKpi, rangeKpis, asRange, RANGE_FACTOR } from "@/lib/dashboard-range";
import { demoDue } from "@/lib/demo-dates";
import { isOverdue } from "@/lib/overdue";
import { isPendingTask } from "@/lib/task-rules";
import { approvals, kpis, sampleTasks, conversations } from "@/mocks/data";

const pct = (v: number, p: number) => Math.round(((v - p) / p) * 1000) / 10;
const comparedNumber = (c: string) => Number(/vs ([\d,]+)/.exec(c)![1].replace(/,/g, ""));
const FLOW = ["b2c", "b2b", "opp", "content"];

beforeEach(() => vi.stubEnv("NODE_ENV", "production"));

describe("dashboard range: value, prior period and delta agree for every range", () => {
  for (const range of ["today", "30d", "90d"] as const) {
    it(`${range}: each flow KPI's delta is worked out from its own value and prior`, () => {
      for (const k of rangeKpis(kpis, range).filter((x) => FLOW.includes(x.id))) {
        expect(k.change).toBe(pct(k.value, comparedNumber(k.comparison)));
      }
    });
  }

  it("the weekly view keeps the stored figures and only gains a period label", () => {
    for (const k of kpis.filter((x) => FLOW.includes(x.id))) {
      const r = rangeKpi(k, "7d");
      expect(r.value).toBe(k.value);
      expect(r.change).toBe(k.change);
      expect(comparedNumber(r.comparison)).toBe(k.prior);
      expect(r.comparison).toMatch(/previous 7 days/);
    }
  });

  it("the stored change matches the stored prior, so the weekly view is correct too", () => {
    for (const k of kpis) if (k.prior !== undefined) expect(k.change - pct(k.value, k.prior)).toBe(0);
  });

  it("the prior-period figure changes with the range (it used to stay at the weekly one)", () => {
    const b2c = kpis.find((k) => k.id === "b2c")!;
    const today = rangeKpi(b2c, "today"), week = rangeKpi(b2c, "7d"), month = rangeKpi(b2c, "30d");
    expect(comparedNumber(today.comparison)).toBeLessThan(comparedNumber(week.comparison));
    expect(comparedNumber(month.comparison)).toBeGreaterThan(comparedNumber(week.comparison));
    expect(today.comparison).toMatch(/yesterday/);
    expect(month.comparison).toMatch(/previous 30 days/);
    expect(today.value / week.value).toBeCloseTo(RANGE_FACTOR.today, 1);
  });

  it("a stock figure (customer total) does not scale and says it is a demo aggregate", () => {
    const cust = kpis.find((k) => k.id === "cust")!;
    for (const range of ["today", "7d", "30d", "90d"]) {
      const r = rangeKpi(cust, range);
      expect(r.value).toBe(cust.value);
      expect(r.change).toBe(cust.change);
      expect(r.comparison).toMatch(/demo aggregate/);
    }
  });

  it("pending approvals pass through, and an unknown or missing range is the weekly view", () => {
    const appr = kpis.find((k) => k.id === "appr")!;
    expect(rangeKpi(appr, "30d")).toEqual(appr);
    expect(asRange("nonsense")).toBe("7d");
    expect(asRange(undefined)).toBe("7d");
    expect(rangeKpi(kpis[0], "nonsense")).toEqual(rangeKpi(kpis[0], "7d"));
  });

  it("small figures never drop below 1 and their delta still follows from the numbers shown", () => {
    const opp = kpis.find((k) => k.id === "b2b")!;
    const t = rangeKpi(opp, "today");
    expect(t.value).toBeGreaterThanOrEqual(1);
    expect(comparedNumber(t.comparison)).toBeGreaterThanOrEqual(1);
    expect(t.change).toBe(pct(t.value, comparedNumber(t.comparison)));
  });

  it("the service applies it: the same query a browser makes returns consistent cards", async () => {
    for (const range of ["today", "30d", "90d"]) {
      const d = await getDashboardSummary(range);
      for (const k of d.kpis.filter((x) => FLOW.includes(x.id))) expect(k.change).toBe(pct(k.value, comparedNumber(k.comparison)));
    }
    expect((await getDashboardSummary("today")).kpis.find((k) => k.id === "b2c")!.comparison).toMatch(/yesterday/);
  });
});

describe("sample dates stay current", () => {
  const NOW = new Date("2027-03-15T09:30:00Z");

  it("demoDue labels relative days and carries a real date", () => {
    expect(demoDue(NOW, 0, { label: "4:00 PM", hourUtc: 10 })).toEqual({ due: "Today, 4:00 PM", dueAt: "2027-03-15T10:00:00.000Z" });
    expect(demoDue(NOW, 1).due).toBe("Tomorrow");
    expect(demoDue(NOW, -1).due).toBe("Yesterday");
    expect(demoDue(NOW, 3).due).toBe("18 Mar");
    expect(demoDue(NOW, 20).due).toBe("04 Apr"); // month rollover
  });

  it("whatever day the demo is opened, exactly one sample task is overdue and none is stale", () => {
    for (const day of ["2026-12-02T08:00:00Z", "2027-03-15T23:59:00Z", "2027-12-31T00:01:00Z", "2028-02-29T12:00:00Z"]) {
      const now = new Date(day);
      const ts = sampleTasks(now);
      expect(ts.filter((t) => isPendingTask(t) && isOverdue(t.dueAt, now)).map((t) => t.id)).toEqual(["t4"]);
      for (const t of ts) expect(Date.parse(t.dueAt!)).toBeGreaterThan(now.getTime() - 2 * 86_400_000);
    }
  });
});

describe("Reports and Tasks agree on what is overdue", () => {
  it("the Operations report counts the same tasks the Tasks page flags", async () => {
    const tasks = await getTasks();
    const flagged = tasks.filter((t) => isPendingTask(t) && isOverdue(t.dueAt)).length;
    const ops = (await getReports()).find((s) => s.label === "Operations")!;
    expect(ops.metrics.find((m) => m.label === "Overdue")!.value).toBe(String(flagged));
    expect(flagged).toBe(1);
  });
});

describe("sample references", () => {
  it("every task, recommendation and conversation points at a record that exists in the sample", async () => {
    const customers = await getCustomers();
    const retailers = await getRetailers();
    const ok = (href: string) => {
      const m = /^\/(customers|retailers)\/([\w-]+)$/.exec(href);
      if (!m) return true; // a list page or another section
      return (m[1] === "customers" ? customers : retailers).some((x) => x.id === m[2]);
    };
    for (const t of await getTasks()) expect(ok(t.href), `${t.title} -> ${t.href}`).toBe(true);
    for (const s of await getSuggestions()) expect(ok(s.href), `${s.title} -> ${s.href}`).toBe(true);
    const brief = await getOrchestratorBrief();
    for (const r of brief.recommendations) expect(ok(r.href), `${r.title} -> ${r.href}`).toBe(true);
    for (const c of await getConversations()) expect(customers.some((x) => x.id === c.customerId), c.customer).toBe(true);
  });
});

describe("conversation threads never claim a message nobody sent", () => {
  it("a thread that needs a person has no reply; a new one shows a draft marked not sent; AI replies are marked sample", () => {
    for (const c of conversations) {
      const reply = c.messages.filter((m) => m.from !== "customer");
      expect(reply.every((m) => m.from !== "human"), `${c.id} has a human message nobody wrote`).toBe(true);
      if (c.status === "needs_human") expect(reply).toHaveLength(0);
      if (c.status === "new") expect(reply[0].text).toMatch(/not sent/i);
      if (c.status === "ai_replied" || c.status === "resolved") expect(reply[0].text).toMatch(/SAMPLE/);
      expect(c.messages.some((m) => /just now/i.test(m.time))).toBe(false);
      expect(c.messages.some((m) => /link to purchase/i.test(m.text))).toBe(false);
    }
  });

  it("the sample B2C reply draft has no bracketed placeholder", () => {
    expect(approvals.find((a) => a.id === "a2")!.preview).not.toMatch(/supplied by the client/);
  });
});
