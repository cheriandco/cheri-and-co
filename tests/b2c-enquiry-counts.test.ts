/** B2C enquiry counts on the live dashboard and in the Orchestrator brief. Application logic only, with a recording fake Supabase client (the same approach as
 *  amazon-a1.test.ts and b2c-screens.test.ts): these do NOT prove RLS or the hosted database, and nothing here talks to an AI provider or any outside service. */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  calls: [] as { table: string; op: string; eq: Record<string, unknown> }[],
  fault: null as null | ((table: string) => { code?: string; message: string } | null),
  rpcs: [] as string[],
}));

vi.mock("next/link", () => ({ default: ({ href, children, ...r }: { href: string; children: ReactNode }) => createElement("a", { href, ...r }, children) }));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "u1@test.invalid" } }, error: null }) },
    rpc: async (fn: string) => { h.rpcs.push(fn); return { data: null, error: { code: "PGRST202", message: "function does not exist" } }; },
    from: (table: string) => {
      const call = { table, op: "select", eq: {} as Record<string, unknown> };
      h.calls.push(call);
      let single = false;
      let window: [number, number] | null = null;
      const inF: Record<string, unknown[]> = {};
      const q: Record<string, unknown> = {
        select: () => q,
        insert: () => { call.op = "insert"; return q; }, update: () => { call.op = "update"; return q; }, upsert: () => { call.op = "upsert"; return q; }, delete: () => { call.op = "delete"; return q; },
        eq: (k: string, v: unknown) => { call.eq[k] = v; return q; },
        in: (k: string, v: unknown[]) => { inF[k] = v; return q; }, gte: () => q, not: () => q, order: () => q, limit: () => q, is: () => q, neq: () => q, lte: () => q, or: () => q,
        range: (a: number, b: number) => { window = [a, b]; return q; },
        single: () => { single = true; return q; }, maybeSingle: () => { single = true; return q; },
        then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
          const fault = h.fault?.(table);
          if (fault) return resolve({ data: null, error: fault });
          let rows = (h.tables[table] ?? []).filter((r) => Object.entries(call.eq).every(([k, v]) => r[k] === v) && Object.entries(inF).every(([k, vs]) => vs.includes(r[k])));
          if (window) rows = rows.slice(window[0], window[1] + 1);
          resolve({ data: single ? (rows[0] ?? null) : rows, error: null });
        },
      };
      return q;
    },
  }),
}));

import { ENQUIRY_SUMMARY_LIMIT, b2cEnquiryHeadline, summarizeEnquiries, type B2cEnquirySummary } from "@/lib/b2c-summary";
import { ENQUIRY_STATUSES, type EnquiryStatus } from "@/types/enquiry";
import { getDashboardSummary, getOrchestratorBrief } from "@/services";
import { getB2cEnquirySummary } from "@/services/b2c-summary";
import { B2cEnquiryCard } from "@/components/b2c-enquiry-card";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER = "99999999-9999-4999-8999-999999999999";
const NOW = new Date("2026-11-25T10:00:00Z");
const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;

const row = (status: EnquiryStatus, n: number, over: Partial<{ subject: string; lastMessageAt: string }> = {}) => ({ id: id(n), status, subject: `Enquiry ${n}`, lastMessageAt: "2026-11-20T10:00:00Z", ...over });
const dbEnquiry = (status: EnquiryStatus, n: number, over: Row = {}): Row => ({
  id: id(n), org_id: ORG, customer_id: null, product_id: null, source: "instagram", status, subject: `Enquiry ${n}`, created_at: "2026-11-20T09:00:00Z", last_message_at: "2026-11-20T10:00:00Z", ...over,
});
const task = (due: string | null, over: Row = {}): Row => ({ id: crypto.randomUUID(), org_id: ORG, source: "B2C enquiry", status: "open", due_at: due, ...over });
const readyOf = (s: B2cEnquirySummary | null) => { if (!s || s.state !== "ready") throw new Error(`expected ready, got ${JSON.stringify(s)}`); return s; };

describe("summary rules (pure)", () => {
  it("counts every status; 'needing a person' is new + draft ready + approved; 'awaiting approval' is separate; replied and closed are finished", () => {
    const s = readyOf(summarizeEnquiries([
      row("new", 1), row("new", 2), row("draft_ready", 3), row("awaiting_approval", 4), row("awaiting_approval", 5), row("approved", 6), row("replied", 7), row("closed", 8), row("closed", 9),
    ], [], NOW));
    expect(s.total).toBe(9);
    expect(s.byStatus).toEqual({ new: 2, draft_ready: 1, awaiting_approval: 2, approved: 1, replied: 1, closed: 2 });
    expect(s.needingAction).toBe(4);
    expect(s.awaitingApproval).toBe(2);
    expect(s.capped).toBe(false);
    expect(Object.keys(s.byStatus).sort()).toEqual([...ENQUIRY_STATUSES].sort());
  });
  it("the longest-waiting enquiry is the oldest one that needs a person; awaiting-approval, replied and closed are never chosen; ties break by id", () => {
    const s = readyOf(summarizeEnquiries([
      row("awaiting_approval", 1, { lastMessageAt: "2026-10-01T00:00:00Z" }), row("closed", 2, { lastMessageAt: "2026-09-01T00:00:00Z" }), row("replied", 3, { lastMessageAt: "2026-09-02T00:00:00Z" }),
      row("new", 5, { lastMessageAt: "2026-11-10T00:00:00Z", subject: "newer" }), row("approved", 4, { lastMessageAt: "2026-11-02T00:00:00Z", subject: "oldest needing" }),
      row("draft_ready", 6, { lastMessageAt: "2026-11-02T00:00:00Z", subject: "tie, larger id" }),
    ], [], NOW));
    expect(s.longestWaiting).toEqual({ id: id(4), subject: "oldest needing", status: "approved", since: "2026-11-02T00:00:00Z" });
    expect(readyOf(summarizeEnquiries([row("awaiting_approval", 1), row("closed", 2)], [], NOW)).longestWaiting).toBeNull();
  });
  it("follow-ups: overdue means the due DATE is before today; due today, later or undated are not overdue; unreadable follow-ups are null, not zero", () => {
    const due = (d: string | null) => ({ dueAt: d });
    const s = readyOf(summarizeEnquiries([row("new", 1)], [due("2026-11-24T00:00:00Z"), due("2026-11-25T00:00:00Z"), due("2026-11-26T00:00:00Z"), due(null), due("2026-10-01T00:00:00Z")], NOW));
    expect(s.followUps).toEqual({ open: 5, overdue: 2 });
    expect(readyOf(summarizeEnquiries([row("new", 1)], null, NOW)).followUps).toBeNull();
    expect(readyOf(summarizeEnquiries([row("new", 1)], [], NOW)).followUps).toEqual({ open: 0, overdue: 0 });
  });
  it("no rows is 'empty'; hitting the row limit marks every count as 'at least'", () => {
    expect(summarizeEnquiries([], [], NOW)).toEqual({ state: "empty" });
    expect(readyOf(summarizeEnquiries([row("new", 1), row("new", 2)], [], NOW, 2)).capped).toBe(true);
    expect(readyOf(summarizeEnquiries([row("new", 1)], [], NOW, 2)).capped).toBe(false);
  });
  it("the Orchestrator sentence names each state apart, pluralises, marks 'at least', adds overdue follow-ups, and never implies delivery", () => {
    expect(b2cEnquiryHeadline(null)).toMatch(/unavailable/);
    expect(b2cEnquiryHeadline({ state: "unavailable" })).toMatch(/unavailable/);
    expect(b2cEnquiryHeadline({ state: "not_set_up" })).toMatch(/not set up in this database/);
    expect(b2cEnquiryHeadline({ state: "empty" })).toBe("No customer enquiries logged yet");
    const one = summarizeEnquiries([row("new", 1)], [{ dueAt: "2026-11-01T00:00:00Z" }], NOW);
    expect(b2cEnquiryHeadline(one)).toBe("1 enquiry needs a person (1 new, 0 to review, 0 approved to send), 0 awaiting approval, 1 follow-up overdue");
    const many = summarizeEnquiries([row("new", 1), row("draft_ready", 2), row("approved", 3), row("awaiting_approval", 4)], [{ dueAt: "2026-11-01T00:00:00Z" }, { dueAt: "2026-11-02T00:00:00Z" }], NOW);
    expect(b2cEnquiryHeadline(many)).toBe("3 enquiries need a person (1 new, 1 to review, 1 approved to send), 1 awaiting approval, 2 follow-ups overdue");
    expect(b2cEnquiryHeadline(summarizeEnquiries([row("closed", 1), row("replied", 2)], [], NOW))).toBe("2 enquiries logged, none waiting on you");
    expect(b2cEnquiryHeadline(summarizeEnquiries([row("new", 1), row("new", 2)], [], NOW, 2))).toMatch(/^At least 2 enquiries need a person/);
    for (const s of [one, many]) expect(b2cEnquiryHeadline(s)).not.toMatch(/\bdelivered\b|\bsent to (the )?customer\b/i);
  });
});

beforeEach(() => {
  vi.stubEnv("AUTH_MODE", "required");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test");
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no outbound request is allowed in these tests"); }));
  h.calls.length = 0; h.rpcs.length = 0; h.fault = null;
  h.tables = {
    memberships: [{ user_id: "u1", org_id: ORG, role: "owner", organizations: { is_demo: false } }],
    enquiries: [], tasks: [], approvals: [], agent_activity: [], profiles: [], customers: [], orders: [], retailers: [], leads: [], products: [],
  };
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const writes = () => h.calls.filter((c) => c.op !== "select");

describe("the read-only service", () => {
  it("counts this organisation's enquiries and open B2C follow-ups only; other organisations' rows and other tasks never count", async () => {
    h.tables.enquiries = [dbEnquiry("new", 1), dbEnquiry("awaiting_approval", 2), dbEnquiry("closed", 3), dbEnquiry("new", 4, { org_id: OTHER })];
    h.tables.tasks = [task("2026-11-01T00:00:00Z"), task("2099-01-01T00:00:00Z"), task("2026-11-01T00:00:00Z", { org_id: OTHER }), task("2026-11-01T00:00:00Z", { source: "B2B lead" }), task("2026-11-01T00:00:00Z", { status: "done" }), task("2099-02-01T00:00:00Z", { status: "postponed" })];
    const s = readyOf(await getB2cEnquirySummary());
    expect(s).toMatchObject({ total: 3, needingAction: 1, awaitingApproval: 1, capped: false, followUps: { open: 3, overdue: 1 } });
    expect(h.calls.filter((c) => c.table === "enquiries").every((c) => c.eq.org_id === ORG)).toBe(true);
    const t = h.calls.find((c) => c.table === "tasks")!;
    expect(t.eq).toMatchObject({ org_id: ORG, source: "B2C enquiry" });
  });
  it("reads past the first page (100 per page) and stops at the 500-row limit, saying 'at least'", async () => {
    h.tables.enquiries = Array.from({ length: 130 }, (_, i) => dbEnquiry("new", i + 1));
    expect(readyOf(await getB2cEnquirySummary())).toMatchObject({ total: 130, capped: false, needingAction: 130 });
    h.tables.enquiries = Array.from({ length: ENQUIRY_SUMMARY_LIMIT + 20 }, (_, i) => dbEnquiry("new", i + 1));
    expect(readyOf(await getB2cEnquirySummary())).toMatchObject({ total: ENQUIRY_SUMMARY_LIMIT, capped: true });
  });
  it("no enquiries is 'empty'; a missing enquiry table is 'not set up'; any other fault is 'unavailable' without the database's words", async () => {
    expect(await getB2cEnquirySummary()).toEqual({ state: "empty" });
    h.fault = (t) => (t === "enquiries" ? { code: "42P01", message: 'relation "public.enquiries" does not exist' } : null);
    expect(await getB2cEnquirySummary()).toEqual({ state: "not_set_up" });
    h.fault = (t) => (t === "enquiries" ? { code: "XX000", message: "secret connection detail" } : null);
    const s = await getB2cEnquirySummary();
    expect(s).toEqual({ state: "unavailable" });
    expect(JSON.stringify(s)).not.toMatch(/secret/);
  });
  it("a failed follow-up read leaves the enquiry counts intact with no follow-up figures", async () => {
    h.tables.enquiries = [dbEnquiry("new", 1)];
    h.fault = (t) => (t === "tasks" ? { code: "XX000", message: "boom" } : null);
    expect(readyOf(await getB2cEnquirySummary())).toMatchObject({ total: 1, needingAction: 1, followUps: null });
  });
  it("a demo organisation gets null and never reads the enquiry tables", async () => {
    h.tables.memberships = [{ user_id: "u1", org_id: ORG, role: "owner", organizations: { is_demo: true } }];
    h.tables.enquiries = [dbEnquiry("new", 1)];
    expect(await getB2cEnquirySummary()).toBeNull();
    expect(h.calls.filter((c) => c.table === "enquiries" || c.table === "tasks")).toHaveLength(0);
  });
  it("is read-only: no write, no database function, no outbound request", async () => {
    h.tables.enquiries = [dbEnquiry("new", 1), dbEnquiry("approved", 2)]; h.tables.tasks = [task("2026-11-01T00:00:00Z")];
    await getB2cEnquirySummary();
    expect(writes()).toHaveLength(0);
    expect(h.rpcs).toHaveLength(0);
    expect(globalThis.fetch as unknown as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });
});

describe("wiring into the dashboard and the Orchestrator", () => {
  it("the live dashboard carries the enquiry summary; the demo dashboard does not", async () => {
    h.tables.enquiries = [dbEnquiry("new", 1)];
    const live = await getDashboardSummary();
    expect(live.b2cLive).toMatchObject({ state: "ready", total: 1, needingAction: 1 });
    expect(live.enquiries).toEqual([]);
    h.tables.memberships = [{ user_id: "u1", org_id: ORG, role: "owner", organizations: { is_demo: true } }];
    expect((await getDashboardSummary()).b2cLive).toBeUndefined();
  });
  it("the B2C line states what was read about enquiries, then the opportunities, and the tile count of pending approvals is untouched", async () => {
    h.tables.enquiries = [dbEnquiry("new", 1), dbEnquiry("approved", 2), dbEnquiry("awaiting_approval", 3)];
    const b = await getOrchestratorBrief();
    const b2c = b.agents.find((a) => a.key === "b2c")!;
    expect(b2c.headline).toBe("2 enquiries need a person (1 new, 0 to review, 1 approved to send), 1 awaiting approval. 0 customer follow-up opportunities to review");
    expect(b2c.pending).toBe(0);
  });
  it("when the enquiry tables are not installed the line says so and still reports the opportunities", async () => {
    h.fault = (t) => (t === "enquiries" ? { code: "42P01", message: "relation does not exist" } : null);
    const b2c = (await getOrchestratorBrief()).agents.find((a) => a.key === "b2c")!;
    expect(b2c.headline).toBe("Customer enquiries are not set up in this database yet. 0 customer follow-up opportunities to review");
  });
  it("a failed enquiry read cannot take the dashboard or the brief down", async () => {
    h.fault = (t) => (t === "enquiries" ? { code: "XX000", message: "boom" } : null);
    expect((await getDashboardSummary()).b2cLive).toEqual({ state: "unavailable" });
    expect((await getOrchestratorBrief()).agents.find((a) => a.key === "b2c")!.headline).toMatch(/^Customer enquiries are unavailable right now\. /);
  });
  it("the Orchestrator adds no recommendation, task or approval and writes nothing", async () => {
    h.tables.enquiries = [dbEnquiry("new", 1)];
    await getOrchestratorBrief();
    await getDashboardSummary();
    expect(writes()).toHaveLength(0);
    expect(h.rpcs.filter((r) => r !== "b2b_handoff_summary")).toHaveLength(0); // the brief already calls that one read-only B-7 summary; nothing from the enquiry counts
  });
  it("a demo organisation's brief keeps its sample B2C line", async () => {
    h.tables.memberships = [{ user_id: "u1", org_id: ORG, role: "owner", organizations: { is_demo: true } }];
    const b2c = (await getOrchestratorBrief()).agents.find((a) => a.key === "b2c")!;
    expect(b2c.headline).toMatch(/enquiries need a reply or a human/);
    expect(h.calls.filter((c) => c.table === "enquiries")).toHaveLength(0);
  });
});

describe("the dashboard card", () => {
  const draw = (s: B2cEnquirySummary) => renderToStaticMarkup(createElement(B2cEnquiryCard, { summary: s }));
  it("shows the counts, the status breakdown and a link to the enquiry that has waited longest", () => {
    const html = draw(summarizeEnquiries([row("new", 1, { subject: "Pearl necklace?", lastMessageAt: "2026-11-01T00:00:00Z" }), row("awaiting_approval", 2), row("closed", 3)], [{ dueAt: "2026-11-01T00:00:00Z" }, { dueAt: null }], NOW));
    expect(html).toMatch(/data-testid="enq-need">1</);
    expect(html).toMatch(/data-testid="enq-approval">1</);
    expect(html).toMatch(/data-testid="enq-overdue">1</);
    expect(html).toMatch(/New 1 · Draft ready 0 · Awaiting approval 1 · Approved 0 · Replied 0 · Closed 1/);
    expect(html).toMatch(/2 open follow-ups/);
    expect(html).toMatch(new RegExp(`href="/b2c\\?enquiry=${id(1)}"`));
    expect(html).toMatch(/Pearl necklace\?/);
    expect(html).toMatch(/The app never sends a message to a customer/);
  });
  it("says so when nothing waits on a person, when follow-ups could not be read, and when the list is capped", () => {
    expect(draw(summarizeEnquiries([row("awaiting_approval", 1)], [], NOW))).toMatch(/Nothing is waiting on a person right now/);
    const unread = draw(summarizeEnquiries([row("new", 1)], null, NOW));
    expect(unread).toMatch(/data-testid="enq-overdue">–</);
    expect(unread).toMatch(/Follow-ups could not be read/);
    expect(draw(summarizeEnquiries([row("new", 1)], [], NOW, 1))).toMatch(/Need a person \(at least\)/);
  });
  it("shows an honest state for not set up, unavailable and empty", () => {
    expect(draw({ state: "not_set_up" })).toMatch(/not set up in this database yet/);
    expect(draw({ state: "unavailable" })).toMatch(/unavailable right now/);
    expect(draw({ state: "empty" })).toMatch(/No enquiries logged yet/);
  });
  it("escapes an enquiry subject that contains markup", () => {
    expect(draw(summarizeEnquiries([row("new", 1, { subject: "<img src=x onerror=alert(1)>" })], [], NOW))).not.toMatch(/<img src=x/);
  });
});

describe("source guard", () => {
  it("the new read modules contain no write, database function, outside call or AI provider", () => {
    for (const f of ["src/lib/b2c-summary.ts", "src/services/b2c-summary.ts"]) {
      const src = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      expect(src, f).not.toMatch(/\.(insert|update|upsert|delete)\(|\brpc\(|\bfetch\(|openai|anthropic|callStructured/i);
    }
  });
});
