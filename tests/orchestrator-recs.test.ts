/** Orchestrator recommendations from actual data (live organisations). Application logic with a recording fake Supabase client: these do NOT prove RLS or the hosted
 *  database, and nothing here uses an AI provider, a messaging channel or any outside service. */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  calls: [] as { table: string; op: string; eq: Record<string, unknown>; inIds?: unknown[]; payload?: Record<string, unknown> }[],
  fault: null as null | ((table: string) => { code?: string; message: string } | null),
  rpcs: [] as string[],
  handoffAwaiting: 0 as number | null,
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
vi.mock("next/link", () => ({ default: ({ href, children, ...r }: { href: string; children: ReactNode }) => createElement("a", { href, ...r }, children) }));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "u1@test.invalid" } }, error: null }) },
    rpc: async (fn: string) => {
      h.rpcs.push(fn);
      if (fn === "b2b_handoff_summary" && h.handoffAwaiting !== null) return { data: { won_leads: 0, completed: 0, pending: 0, awaiting: h.handoffAwaiting, awaiting_leads: [] }, error: null };
      return { data: null, error: { code: "PGRST202", message: "function does not exist" } };
    },
    from: (table: string) => {
      const call: { table: string; op: string; eq: Record<string, unknown>; inIds?: unknown[]; payload?: Record<string, unknown> } = { table, op: "select", eq: {} };
      h.calls.push(call);
      let single = false;
      let window: [number, number] | null = null;
      const inF: Record<string, unknown[]> = {};
      const q: Record<string, unknown> = {
        select: () => q,
        insert: (payload: Record<string, unknown>) => { call.op = "insert"; call.payload = payload; return q; }, update: () => { call.op = "update"; return q; }, upsert: () => { call.op = "upsert"; return q; }, delete: () => { call.op = "delete"; return q; },
        eq: (k: string, v: unknown) => { call.eq[k] = v; return q; },
        in: (k: string, vs: unknown[]) => { inF[k] = vs; return q; },
        gte: () => q, not: () => q, order: () => q, limit: () => q, is: () => q, neq: () => q, lte: () => q, or: () => q,
        range: (a: number, b: number) => { window = [a, b]; return q; },
        single: () => { single = true; return q; }, maybeSingle: () => { single = true; return q; },
        then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
          const fault = h.fault?.(table);
          if (fault) return resolve({ data: null, error: fault });
          if (call.op === "insert") return resolve({ data: single ? { id: "new-1", status: "open", assignee_id: null, ...call.payload } : [{ id: "new-1", ...call.payload }], error: null });
          let rows = (h.tables[table] ?? []).filter((r) => Object.entries(call.eq).every(([k, v]) => r[k] === v));
          rows = rows.filter((r) => Object.entries(inF).every(([k, vs]) => vs.includes(r[k])));
          if (window) rows = rows.slice(window[0], window[1] + 1);
          resolve({ data: single ? (rows[0] ?? null) : rows, error: null });
        },
      };
      return q;
    },
  }),
}));

import { b2cRecommendations, mergeRecommendations, operationalRecommendations, MAX_RECOMMENDATIONS } from "@/lib/orchestrator-recs";
import { summarizeEnquiries, type B2cEnquirySummary } from "@/lib/b2c-summary";
import type { Suggestion } from "@/lib/agent-logic";
import type { EnquiryStatus } from "@/types/enquiry";
import { getOrchestratorBrief, getSuggestions } from "@/services";
import { OrchestratorCard, SuggestionList } from "@/components/agent-views";
import { GET as getSuggestionsRoute, POST as postSuggestionRoute } from "@/app/api/crm/suggestions/route";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER = "99999999-9999-4999-8999-999999999999";
const NOW = new Date("2026-11-25T10:00:00Z");
const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (status: EnquiryStatus, n: number, over: Partial<{ subject: string; lastMessageAt: string }> = {}) => ({ id: id(n), status, subject: `Enquiry ${n}`, lastMessageAt: "2026-11-20T10:00:00Z", ...over });
const ready = (rows: ReturnType<typeof row>[], fu: { dueAt: string | null }[] | null = [], readyIds: Set<string> | null = new Set()): Extract<B2cEnquirySummary, { state: "ready" }> => {
  const s = summarizeEnquiries(rows, fu, NOW, 500, readyIds);
  if (s.state !== "ready") throw new Error("expected ready");
  return s;
};
const keys = (r: Suggestion[]) => r.map((x) => x.key);

describe("B2C recommendations (pure rules over the real counts)", () => {
  it("each status that needs a person produces one specific recommendation, with the measured count as evidence", () => {
    const recs = b2cRecommendations(ready([row("new", 1), row("new", 2), row("draft_ready", 3), row("approved", 4)]));
    expect(keys(recs)).toEqual(["b2c-new", "b2c-draft-ready", "b2c-approved"]);
    expect(recs[0]).toMatchObject({ agent: "b2c", title: "Draft replies for 2 new enquiries", href: "/b2c?status=new", evidence: "2 enquiries with status New" });
    expect(recs[1].evidence).toBe("1 enquiry with status Draft ready");
    expect(recs[2].title).toBe("Send 1 approved reply and record it");
    for (const r of recs) expect(r.evidence).toMatch(/\d/);
  });
  it("approved wording says a person sends it outside the app; nothing claims a message was or will be sent by the app", () => {
    for (const r of b2cRecommendations(ready([row("new", 1), row("draft_ready", 2), row("approved", 3)], [{ dueAt: "2026-11-01T00:00:00Z" }], new Set([id(1)])))) {
      expect(`${r.title} ${r.reason}`).not.toMatch(/\b(automatically|we will send|will be sent|has been sent|delivered)\b/i);
    }
    expect(b2cRecommendations(ready([row("approved", 1)]))[0].reason).toMatch(/sends nothing/i);
  });
  it("replies waiting for an approver get NO recommendation of their own (the cross-agent 'pending approvals' one already covers them)", () => {
    expect(b2cRecommendations(ready([row("awaiting_approval", 1), row("awaiting_approval", 2)]))).toEqual([]);
  });
  it("replied and closed enquiries produce nothing", () => {
    expect(b2cRecommendations(ready([row("replied", 1), row("closed", 2)]))).toEqual([]);
  });
  it("overdue follow-ups: only when some are past due; due today is not overdue; evidence shows overdue of open", () => {
    const rows = [row("closed", 1)];
    expect(keys(b2cRecommendations(ready(rows, [{ dueAt: "2026-11-25T00:00:00Z" }, { dueAt: null }])))).toEqual([]);
    const recs = b2cRecommendations(ready(rows, [{ dueAt: "2026-11-24T00:00:00Z" }, { dueAt: "2026-11-01T00:00:00Z" }, { dueAt: "2026-12-01T00:00:00Z" }]));
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ key: "b2c-overdue-followups", title: "Clear 2 overdue enquiry follow-ups", href: "/tasks", evidence: "2 of 3 open enquiry follow-ups past their due date" });
  });
  it("conversion opportunity: ready-to-buy customers who still need a person come first and point at the oldest one; a ready customer whose reply is with an approver does not count", () => {
    const rows = [row("new", 1, { lastMessageAt: "2026-11-22T00:00:00Z" }), row("draft_ready", 2, { lastMessageAt: "2026-11-10T00:00:00Z" }), row("awaiting_approval", 3), row("replied", 4)];
    const recs = b2cRecommendations(ready(rows, [], new Set([id(1), id(2), id(3), id(4)])));
    expect(recs[0]).toMatchObject({ key: "b2c-ready-to-buy", title: "Reply to 2 customers who are ready to buy", href: `/b2c?enquiry=${id(2)}`, priority: "high", evidence: "2 enquiries needing a person read as ready to buy" });
  });
  it("not read means no recommendation, never a guessed one: unreadable ready-to-buy and follow-ups are skipped; unavailable, not-set-up, empty and null produce nothing", () => {
    expect(keys(b2cRecommendations(ready([row("new", 1)], null, null)))).toEqual(["b2c-new"]);
    for (const s of [null, { state: "unavailable" }, { state: "not_set_up" }, { state: "empty" }] as (B2cEnquirySummary | null)[]) expect(b2cRecommendations(s)).toEqual([]);
  });
});

describe("operational recommendations and the merged list", () => {
  it("won leads awaiting handoff and overdue tasks each produce one recommendation with evidence; zero and not-read produce none", () => {
    const recs = operationalRecommendations({ awaitingHandoff: 2, overdueTasks: 1 });
    expect(recs.map((r) => [r.key, r.agent, r.evidence])).toEqual([["b2b-handoff", "b2b", "2 won leads awaiting handoff"], ["crm-overdue-tasks", "crm", "1 open task past their due date"]]);
    expect(recs[0].reason).toMatch(/nothing is created automatically/i);
    expect(operationalRecommendations({ awaitingHandoff: 0, overdueTasks: 0 })).toEqual([]);
    expect(operationalRecommendations({ awaitingHandoff: null, overdueTasks: null })).toEqual([]);
  });
  const sug = (key: string, priority: Suggestion["priority"], title = key): Suggestion => ({ key, agent: "crm", title, reason: "r", href: "/x", priority, due: "Today" });
  it("no duplicate keys; an open task with the same title hides the suggestion; most urgent first; stable within a priority; capped", () => {
    const merged = mergeRecommendations([sug("a", "low"), sug("dup", "high"), sug("b", "medium")], [sug("dup", "low"), sug("c", "high"), sug("d", "medium", "Already a task")], new Set(["Already a task"]));
    expect(keys(merged)).toEqual(["c", "b", "dup", "a"]);
    expect(merged.find((x) => x.key === "dup")!.priority).toBe("low"); // the first occurrence wins: the new rule's wording is kept, not doubled
    const many = mergeRecommendations([], Array.from({ length: 20 }, (_, i) => sug(`k${i}`, "medium")), new Set());
    expect(many).toHaveLength(MAX_RECOMMENDATIONS);
    expect(keys(many)[0]).toBe("k0");
  });
});

const dbEnquiry = (status: EnquiryStatus, n: number, over: Row = {}): Row => ({
  id: id(n), org_id: ORG, customer_id: null, product_id: null, source: "instagram", status, subject: `Enquiry ${n}`, created_at: "2026-11-20T09:00:00Z", last_message_at: "2026-11-20T10:00:00Z", ...over,
});
const msg = (n: number, body: string, over: Row = {}): Row => ({ id: crypto.randomUUID(), org_id: ORG, enquiry_id: id(n), direction: "inbound", body, ...over });

beforeEach(() => {
  vi.stubEnv("AUTH_MODE", "required");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test");
  h.calls.length = 0; h.rpcs.length = 0; h.fault = null; h.handoffAwaiting = 0;
  h.tables = {
    memberships: [{ user_id: "u1", org_id: ORG, role: "owner", organizations: { is_demo: false } }],
    enquiries: [], enquiry_messages: [], tasks: [], approvals: [], profiles: [{ id: "u1", display_name: "Priya" }], agent_activity: [], audit_log: [], customers: [], retailers: [], leads: [],
  };
});
afterEach(() => { vi.unstubAllEnvs(); });

const brief = async () => (await getOrchestratorBrief()).recommendations;

describe("live brief and suggestion list use the same actual data", () => {
  it("enquiries in the database become B2C recommendations in the brief, and the suggestion list (what 'Create task' reads) holds the same keys", async () => {
    h.tables.enquiries = [dbEnquiry("new", 1), dbEnquiry("approved", 2), dbEnquiry("replied", 3)];
    const fromBrief = await brief();
    expect(keys(fromBrief)).toEqual(expect.arrayContaining(["b2c-new", "b2c-approved"]));
    expect(keys(await getSuggestions()).sort()).toEqual(keys(fromBrief).sort());
  });
  it("a customer who wrote that they want to buy is surfaced as a conversion opportunity (read from their own messages, nothing stored)", async () => {
    h.tables.enquiries = [dbEnquiry("new", 1), dbEnquiry("new", 2)];
    h.tables.enquiry_messages = [msg(1, "I want to buy the gold necklace, please send the payment link"), msg(2, "What are your shop hours?")];
    const recs = await brief();
    const r = recs.find((x) => x.key === "b2c-ready-to-buy");
    expect(r).toMatchObject({ evidence: "1 enquiry needing a person read as ready to buy", href: `/b2c?enquiry=${id(1)}` });
    expect(recs[0].key).toBe("b2c-ready-to-buy");
    expect(h.calls.every((c) => c.op === "select")).toBe(true); // reading only
  });
  it("overdue follow-ups come from this organisation's open B2C tasks; overdue general tasks exclude them (counted once); other organisations' rows never count", async () => {
    const past = "2026-01-01T00:00:00Z";
    h.tables.enquiries = [dbEnquiry("closed", 1)];
    h.tables.tasks = [
      { id: "t1", org_id: ORG, source: "B2C enquiry", status: "open", due_at: past, title: "Follow up", priority: "medium", assignee_id: null, related_ref: `/b2c?enquiry=${id(1)}` },
      { id: "t2", org_id: ORG, source: "Manual", status: "open", due_at: past, title: "Call supplier", priority: "medium", assignee_id: null, related_ref: null },
      { id: "t3", org_id: OTHER, source: "B2C enquiry", status: "open", due_at: past, title: "Other org", priority: "medium", assignee_id: null, related_ref: null },
      { id: "t4", org_id: OTHER, source: "Manual", status: "open", due_at: past, title: "Other org manual", priority: "medium", assignee_id: null, related_ref: null },
    ];
    const recs = await brief();
    expect(recs.find((r) => r.key === "b2c-overdue-followups")?.evidence).toBe("1 of 1 open enquiry follow-up past their due date");
    expect(recs.find((r) => r.key === "crm-overdue-tasks")?.evidence).toBe("1 open task past their due date");
  });
  it("organisation isolation: another organisation's enquiries produce no recommendation here, and every read is filtered to this organisation", async () => {
    h.tables.enquiries = [{ ...dbEnquiry("new", 1), org_id: OTHER }, { ...dbEnquiry("approved", 2), org_id: OTHER }];
    expect(keys(await brief()).filter((k) => k.startsWith("b2c-"))).toEqual([]);
    const reads = h.calls.filter((c) => ["enquiries", "enquiry_messages", "tasks"].includes(c.table));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((c) => c.eq.org_id === ORG)).toBe(true);
  });
  it("won leads awaiting handoff appear when the handoff summary says so, and not when it cannot be read", async () => {
    h.handoffAwaiting = 3;
    expect((await brief()).find((r) => r.key === "b2b-handoff")?.evidence).toBe("3 won leads awaiting handoff");
    h.handoffAwaiting = null;
    expect(keys(await brief())).not.toContain("b2b-handoff");
  });
  it("missing data: migrations not applied or unreadable tables mean no B2C recommendation and no crash; the existing rules still work", async () => {
    h.tables.approvals = [{ id: "a1", org_id: ORG, title: "Reply", type: "x", generated_by: "b2c", status: "pending", preview: "p", meta: null, created_at: "2026-11-20T00:00:00Z" }];
    h.fault = (t) => (t === "enquiries" ? { code: "42P01", message: 'relation "public.enquiries" does not exist' } : null);
    const recs = await brief();
    expect(keys(recs).filter((k) => k.startsWith("b2c-"))).toEqual([]);
    expect(keys(recs)).toContain("crm-approvals");
  });
  it("an unreadable message table skips only the ready-to-buy recommendation; the status-based ones remain", async () => {
    h.tables.enquiries = [dbEnquiry("new", 1)];
    h.fault = (t) => (t === "enquiry_messages" ? { code: "XX000", message: "boom" } : null);
    expect(keys(await brief())).toEqual(expect.arrayContaining(["b2c-new"]));
    expect(keys(await brief())).not.toContain("b2c-ready-to-buy");
  });
  it("a task already open with the same title hides that recommendation (no duplicate work)", async () => {
    h.tables.enquiries = [dbEnquiry("new", 1)];
    h.tables.tasks = [{ id: "t9", org_id: ORG, source: "B2C Sales Agent", status: "open", due_at: null, title: "Draft replies for 1 new enquiry", priority: "high", assignee_id: null, related_ref: "/b2c?status=new" }];
    expect(keys(await brief())).not.toContain("b2c-new");
  });
  it("the brief never writes, calls no database function other than the read-only handoff summary, and uses no AI", async () => {
    h.tables.enquiries = [dbEnquiry("new", 1)];
    await brief(); await getSuggestions();
    expect(h.calls.filter((c) => c.op !== "select")).toEqual([]);
    expect(h.rpcs.filter((f) => f !== "b2b_handoff_summary")).toEqual([]);
  });
});

describe("demo organisation and rendering", () => {
  it("a demo organisation keeps the sample recommendations: no B2C enquiry recommendation, no enquiry read", async () => {
    h.tables.memberships = [{ user_id: "u1", org_id: ORG, role: "owner", organizations: { is_demo: true } }];
    h.tables.enquiries = [dbEnquiry("new", 1)];
    expect(keys(await brief()).filter((k) => k.startsWith("b2c-"))).toEqual([]);
    expect(h.calls.some((c) => c.table === "enquiries" || c.table === "enquiry_messages")).toBe(false);
  });
  it("the panel and the list show 'Based on' for a recommendation that has evidence and not for one that has none, and say nothing is sent until a person acts", () => {
    const withEv: Suggestion = { key: "b2c-new", agent: "b2c", title: "Draft replies for 1 new enquiry", reason: "r", href: "/b2c?status=new", priority: "high", due: "Today", evidence: "1 enquiry with status New" };
    const without: Suggestion = { key: "crm-approvals", agent: "crm", title: "Clear 1 pending approval", reason: "r", href: "/approvals", priority: "medium", due: "Today" };
    const html = renderToStaticMarkup(createElement(SuggestionList, { items: [withEv, without] }));
    expect(html.match(/Based on:/g)).toHaveLength(1);
    expect(html).toContain("1 enquiry with status New");
    const brief = { agents: [], recommendations: [withEv, without], feed: [], totals: { pending: 0, openTasks: 0, hotLeads: 0 } };
    const panel = renderToStaticMarkup(createElement(OrchestratorCard, { brief }));
    expect(panel.match(/Based on:/g)).toHaveLength(1);
    expect(panel).toMatch(/Nothing is created or sent until a person acts/);
  });
  it("source guard: the rules module and the signal read are free of AI, network, messaging and write calls", () => {
    for (const f of ["src/lib/orchestrator-recs.ts", "src/services/task-signals.ts"]) {
      const src = readFileSync(f, "utf8");
      expect(src).not.toMatch(/openai|anthropic|fetch\(|whatsapp|twilio|sendgrid|nodemailer|\.insert\(|\.update\(|\.delete\(|\.upsert\(|\.rpc\(/i);
    }
  });
});

describe("permissions on the recommendation routes (enforced on the server)", () => {
  const hdr = { host: "app.test", origin: "https://app.test", "content-type": "application/json" };
  const post = (key: string) => postSuggestionRoute(new Request("https://app.test/api/crm/suggestions", { method: "POST", headers: hdr, body: JSON.stringify({ key }) }));
  const asRole = (role: string) => { h.tables.memberships = [{ user_id: "u1", org_id: ORG, role, organizations: { is_demo: false } }]; };
  beforeEach(() => { h.tables.enquiries = [dbEnquiry("new", 1)]; });
  it("every member, viewers included, can read the recommendations (including the B2C ones)", async () => {
    for (const role of ["owner", "admin", "approver", "staff", "viewer"]) {
      asRole(role);
      const res = await getSuggestionsRoute();
      expect(res.status, role).toBe(200);
      expect(keys((await res.json() as { data: Suggestion[] }).data), role).toContain("b2c-new");
    }
  });
  it("a viewer cannot turn a recommendation into a task: 403 and nothing is written", async () => {
    asRole("viewer");
    expect((await post("b2c-new")).status).toBe(403);
    expect(h.calls.filter((c) => c.op !== "select")).toEqual([]);
  });
  it("staff can; the task is created for this organisation under the B2C agent (not as a B2C enquiry follow-up, so the one-open-follow-up rule is not touched)", async () => {
    asRole("staff");
    const res = await post("b2c-new");
    expect(res.status).toBe(201);
    const ins = h.calls.find((c) => c.table === "tasks" && c.op === "insert");
    expect(ins?.payload?.org_id).toBe(ORG);
    const body = await res.json() as { data: { source: string; title: string } };
    expect(body.data.source).toBe("B2C Sales Agent");
    expect(body.data.title).toBe("Draft replies for 1 new enquiry");
  });
  it("an unknown or foreign key is a 404, never a task; a cross-site request is refused", async () => {
    asRole("owner");
    expect((await post("b2c-does-not-exist")).status).toBe(404);
    const cross = await postSuggestionRoute(new Request("https://app.test/api/crm/suggestions", { method: "POST", headers: { ...hdr, origin: "https://evil.test" }, body: JSON.stringify({ key: "b2c-new" }) }));
    expect(cross.status).toBe(403);
    expect(h.calls.filter((c) => c.op === "insert")).toEqual([]);
  });
});
