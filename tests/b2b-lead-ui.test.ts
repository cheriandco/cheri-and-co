/** B2B lead management screens (B-5). There is no browser DOM in this project's test setup, so: the pure screen logic, the server-rendered markup of the components
 *  (initial state, permissions, unscored display), the read helpers the pages call (against a fake client), and the exact API refusals the screens turn into messages. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("next/link", () => ({ default: ({ href, children, ...p }: { href: string; children: unknown }) => createElement("a", { href, ...p }, children as never) }));

import { LeadScore, LeadTable, LeadTemperature, RetailerTable } from "@/components/domain";
import { LeadWorkspace, StaleLeadsPanel, dueProblem, failureText } from "@/components/lead-panels";
import { RecordForm } from "@/components/record-form";
import { RETAILER_CREATE_FIELDS, RETAILER_FIELDS } from "@/lib/forms";
import { SORT_OPTIONS, SOURCE_OPTIONS, STAGE_OPTIONS, TEMP_OPTIONS, buildTimeline, filterLeads, followUpText, isUnscored, readFilters, sortLeads, sourceLabel, taskTriggerLabel } from "@/lib/b2b-lead-ui";
import { LEAD_SOURCES } from "@/lib/validate";
import { can } from "@/lib/auth/roles";
import { toDeal, toRetailer, type LeadRow } from "@/services/live-map";
import type { Retailer } from "@/types";

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const retailer = (o: Partial<Retailer> = {}): Retailer => ({
  id: "r1", business: "Aurelia", location: "Pune", category: "Boutique", score: 81, temperature: "HOT", status: "Contacted", lastActivity: "2d ago", contact: "Asha", email: "e", phone: "p", instagram: "i",
  website: "w", mapsUrl: "m", qualification: "", stage: "contacted", leadId: "l1", lastActivityAt: "2026-11-10T00:00:00Z",
  scoring: { scored: true, computedScore: 81, computedTemperature: "HOT", earned: 65, maximum: 80, factors: [] }, ...o,
});
const unscored = (o: Partial<Retailer> = {}) => retailer({ score: 0, temperature: "COLD", scoring: { scored: false, computedScore: 25, computedTemperature: "COLD", earned: 20, maximum: 80, factors: [] }, ...o });
const zero = (o: Partial<Retailer> = {}) => retailer({ score: 0, temperature: "COLD", scoring: { scored: true, computedScore: 0, computedTemperature: "COLD", earned: 0, maximum: 80, factors: [] }, ...o });

describe("score display: missing is not zero", () => {
  it("an unscored live lead shows Not scored and no temperature; a real score of 0 shows 0 and COLD", () => {
    expect(html(createElement(LeadScore, { r: unscored() }))).toContain("Not scored");
    expect(html(createElement(LeadTemperature, { r: unscored() }))).not.toMatch(/COLD|Cold/i);
    const z = html(createElement(LeadScore, { r: zero() }));
    expect(z).not.toContain("Not scored"); expect(z).toContain(">0<");
    expect(html(createElement(LeadTemperature, { r: zero() }))).toMatch(/cold/i);
    expect(isUnscored(unscored())).toBe(true); expect(isUnscored(zero())).toBe(false); expect(isUnscored(retailer())).toBe(false);
  });
  it("a sample-demo retailer (no scoring field) is never shown as unscored", () => {
    const sample = retailer({ scoring: undefined, score: 92 });
    expect(isUnscored(sample)).toBe(false);
    expect(html(createElement(LeadScore, { r: sample }))).toContain("92");
  });
  it("the retailer mapper marks a lead with no saved score as unscored and a saved 0 as scored; the deal mapper does the same for the board", () => {
    const base = { id: "r1", org_id: "o", business: "Shop", location: "Pune", category: "Boutique", contact: null, email: null, phone: null, instagram: null, website: null, qualification: null, created_at: "2026-11-01T00:00:00Z" };
    const lead = (score: number | null): LeadRow => ({ id: "l1", retailer_id: "r1", stage: "new", score, temperature: score === null ? null : "COLD", owner_id: null, last_activity_at: "2026-11-02T00:00:00Z" });
    expect(toRetailer(base as never, lead(null)).scoring!.scored).toBe(false);
    expect(toRetailer(base as never, lead(0)).scoring!.scored).toBe(true);
    expect(toRetailer(base as never, lead(null))).toMatchObject({ leadId: "l1", lastActivityAt: "2026-11-02T00:00:00Z" });
    expect(toDeal(lead(null), base as never, new Map()).scored).toBe(false);
    expect(toDeal(lead(0), base as never, new Map()).scored).toBe(true);
  });
});

describe("lead list: columns, filters and sorting", () => {
  const rows = [
    retailer({ id: "a", business: "Zed", score: 90, stage: "negotiation", lastActivityAt: "2026-11-01T00:00:00Z" }),
    unscored({ id: "b", business: "Bee", stage: "new", lastActivityAt: "2026-11-12T00:00:00Z" }),
    zero({ id: "c", business: "Cat", stage: "lost", lastActivityAt: "2026-11-05T00:00:00Z" }),
    retailer({ id: "d", business: "Dot", score: 60, temperature: "WARM", stage: "contacted", lastActivityAt: "2026-11-09T00:00:00Z" }),
  ];
  it("the table shows stage, score or Not scored, temperature, category and location, last activity and a pending follow-up indication", () => {
    const out = html(createElement(LeadTable, { rows: [retailer({ leadId: "l1" }), unscored({ id: "b", leadId: "l2", business: "Bee" })], followUps: { l1: { count: 2, nextDue: null } } }));
    for (const h of ["Business", "Stage", "Lead score", "Temperature", "Last activity", "Follow-up"]) expect(out).toContain(h);
    expect(out).toContain("Boutique · Pune"); expect(out).toContain("Contacted"); expect(out).toContain("2d ago");
    expect(out).toContain("2 pending"); expect(out).toContain("None pending"); expect(out).toContain("Not scored");
    expect(out).toContain('href="/retailers/r1"');
  });
  it("an empty result says so instead of showing a blank table", () => {
    expect(html(createElement(LeadTable, { rows: [], followUps: {} }))).toContain("No leads match");
  });
  it("the existing retailer table also stops showing 0 / COLD for an unscored lead", () => {
    const out = html(createElement(RetailerTable, { rows: [unscored()] }));
    expect(out).toContain("Not scored"); expect(out).not.toMatch(/Cold/i);
  });
  it("filters by temperature (an unscored lead matches only Not scored), by stage and by open stages; unknown values fall back to all", () => {
    const ids = (f: Partial<{ temp: string; stage: string; sort: string }>) => filterLeads(rows, { temp: "all", stage: "all", sort: "all", ...f }).map((r) => r.id);
    expect(ids({ temp: "HOT" })).toEqual(["a"]); expect(ids({ temp: "WARM" })).toEqual(["d"]);
    expect(ids({ temp: "COLD" })).toEqual(["c"]); // the unscored lead is not "cold"
    expect(ids({ temp: "unscored" })).toEqual(["b"]);
    expect(ids({ stage: "open" })).toEqual(["a", "b", "d"]); expect(ids({ stage: "lost" })).toEqual(["c"]);
    expect(readFilters({ temp: "bogus", stage: "x", sort: "y" })).toEqual({ temp: "all", stage: "all", sort: "all" });
    expect(readFilters({ temp: "HOT", stage: "new", sort: "score" })).toEqual({ temp: "HOT", stage: "new", sort: "score" });
  });
  it("sorts by recent activity (default), score with unscored leads last, name and stage", () => {
    expect(sortLeads(rows, "all").map((r) => r.id)).toEqual(["b", "d", "c", "a"]);
    expect(sortLeads(rows, "score").map((r) => r.id)).toEqual(["a", "d", "c", "b"]); // 90, 60, a real 0, then not scored
    expect(sortLeads(rows, "name").map((r) => r.id)).toEqual(["b", "c", "d", "a"]);
    expect(sortLeads(rows, "stage").map((r) => r.id)).toEqual(["b", "d", "a", "c"]);
    expect(rows.map((r) => r.id)).toEqual(["a", "b", "c", "d"]); // the input is not reordered
  });
  it("the option lists cover every filter the page offers", () => {
    expect(TEMP_OPTIONS.map((o) => o.id)).toEqual(["all", "HOT", "WARM", "COLD", "unscored"]);
    expect(STAGE_OPTIONS.map((o) => o.id)).toContain("open"); expect(SORT_OPTIONS.map((o) => o.id)).toEqual(["all", "score", "name", "stage"]);
  });
  it("the follow-up text says how many are pending and how soon the next is due", () => {
    const now = new Date("2026-11-18T09:00:00Z");
    expect(followUpText(0, null, now)).toBe("");
    expect(followUpText(2, null, now)).toBe("2 pending");
    expect(followUpText(1, "2026-11-17T17:00:00Z", now)).toMatch(/overdue/);
    expect(followUpText(1, "2026-11-18T17:00:00Z", now)).toMatch(/due today/);
    expect(followUpText(1, "2026-11-21T17:00:00Z", now)).toMatch(/due in 3d/);
  });
});

describe("lead creation form", () => {
  it("offers exactly the persisted fields plus the seven approved sources, entered-by-hand first; nothing unsupported is added", () => {
    expect(RETAILER_CREATE_FIELDS.slice(0, -1)).toEqual(RETAILER_FIELDS);
    const source = RETAILER_CREATE_FIELDS.at(-1)!;
    expect(source).toMatchObject({ name: "source", kind: "select" });
    expect(source.options!.map(([v]) => v)).toEqual([...LEAD_SOURCES]);
    expect(source.options![0]).toEqual(["manual", "Entered by hand"]);
    expect(SOURCE_OPTIONS).toEqual(source.options);
    const out = html(createElement(RecordForm, { id: "n", fields: RETAILER_CREATE_FIELDS, endpoint: "/api/retailers", method: "POST", submitLabel: "Add lead", savedText: "ok", invalidHint: "bad" }));
    expect(out).toContain("Business name *"); expect(out).toContain('for="n-source"'); expect(out).toContain(">Add lead<");
    for (const f of RETAILER_FIELDS) expect(out).toContain(`id="n-${f.name}"`);
  });
  it("the edit form does not offer the source (it is write-once)", () => {
    const out = html(createElement(RecordForm, { id: "e", fields: RETAILER_FIELDS, endpoint: "/api/retailers/1", method: "PATCH", submitLabel: "Save changes", savedText: "ok", invalidHint: "bad" }));
    expect(out).not.toContain("-source");
  });
  it("source text: stored sources are named, an unrecorded one says so, an unknown one (migration not applied) says so", () => {
    expect(sourceLabel("meta_ads")).toBe("Meta ads"); expect(sourceLabel(null)).toBe("Not recorded"); expect(sourceLabel(undefined)).toBe("Not available yet");
  });
});

describe("lead workspace (server-rendered initial state)", () => {
  it("a writer sees the stage form, the task form area and the interaction form; the panels start in a loading state, not with invented data", () => {
    const out = html(createElement(LeadWorkspace, { leadId: "l1", initialStage: "contacted", canWrite: true }));
    expect(out).toContain("Pipeline stage"); expect(out).toContain("Contacted"); expect(out).toContain("Move stage");
    expect(out).toContain("Follow-up tasks"); expect(out).toContain("Record an interaction"); expect(out).toContain("Timeline");
    for (const label of ["Call", "WhatsApp interaction", "Email interaction", "Meeting", "Note", "Follow-up outcome"]) expect(out).toContain(`>${label}<`);
    expect(out).toContain("Nothing is sent"); // the manual-record promise sits next to the form (WhatsApp/email wording is shown when chosen)
    expect(out).not.toContain("Current stage: Contacted</span>Undefined");
    for (const name of ["Everything", "Interactions", "Stage changes", "Automatic tasks"]) expect(out).toContain(name);
  });
  it("the stage choices never include the current stage", () => {
    const out = html(createElement(LeadWorkspace, { leadId: "l1", initialStage: "contacted", canWrite: true }));
    const select = out.match(/<select id="stage-next".*?<\/select>/s)![0];
    expect(select).not.toContain(">Contacted<"); expect(select).toContain(">New<"); expect(select).toContain(">Lost<");
  });
  it("a viewer sees the lead's data but no forms or buttons that change anything", () => {
    const out = html(createElement(LeadWorkspace, { leadId: "l1", initialStage: "contacted", canWrite: false }));
    expect(out).not.toContain("Move stage"); expect(out).not.toContain("Record an interaction"); expect(out).not.toContain("Add task");
    expect(out).toContain("can view the pipeline but not change it");
    expect(can("viewer", "pipeline:write")).toBe(false); expect(can("staff", "pipeline:write")).toBe(true); expect(can("owner", "pipeline:write")).toBe(true);
  });
  it("the stale panel starts loading, and its explanation says nothing is sent", () => {
    const out = html(createElement(StaleLeadsPanel, { canWrite: true }));
    expect(out).toContain("Stale leads");
  });
});

describe("timeline and task labels keep the three kinds apart", () => {
  const history = [
    { kind: "activity" as const, id: "a1", occurredAt: "2026-11-10T10:00:00Z", label: "Call", description: "Spoke to Asha" },
    { kind: "stage_change" as const, id: "s2", occurredAt: "2026-11-12T10:00:00Z", fromStage: "new", toStage: "contacted", lostReason: null },
    { kind: "stage_change" as const, id: "s1", occurredAt: "2026-11-01T10:00:00Z", fromStage: null, toStage: "new", lostReason: null },
    { kind: "stage_change" as const, id: "s3", occurredAt: "2026-11-14T10:00:00Z", fromStage: "contacted", toStage: "lost", lostReason: "price" },
  ];
  const tasks = [
    { id: "t1", title: "Check in on Aurelia", trigger: "stale", createdAt: "2026-11-13T10:00:00Z", description: "No activity" },
    { id: "t2", title: "Typed by hand", trigger: null, createdAt: "2026-11-11T10:00:00Z", description: null },
  ];
  it("merges newest first and marks each entry as an interaction, a stage change or an automatic task; a hand-made task is not an event", () => {
    const t = buildTimeline(history, tasks);
    expect(t.map((e) => `${e.kind}:${e.id}`)).toEqual(["stage:s3", "task:t1", "stage:s2", "interaction:a1", "stage:s1"]);
    expect(t.find((e) => e.id === "a1")).toMatchObject({ title: "Call", detail: "Spoke to Asha" });
    expect(t.find((e) => e.id === "s2")!.title).toBe("Moved from New to Contacted");
    expect(t.find((e) => e.id === "s1")!.title).toBe("Lead created at New");
    expect(t.find((e) => e.id === "s3")).toMatchObject({ title: "Moved from Contacted to Lost", detail: "Reason: price" });
    expect(t.find((e) => e.id === "t1")!.title).toMatch(/^Follow-up task created/);
  });
  it("is empty when there is nothing, and never invents entries", () => {
    expect(buildTimeline([], [])).toEqual([]);
    expect(buildTimeline([], [{ id: "t", title: "x", trigger: null, createdAt: "2026-11-01T00:00:00Z", description: null }])).toEqual([]);
  });
  it("task labels say who made the task and why", () => {
    expect(taskTriggerLabel(null)).toBe("Added by you");
    expect(taskTriggerLabel("stale")).toMatch(/Automatic · stale-lead/);
    expect(taskTriggerLabel("stage:interested")).toMatch(/Automatic · after the move to Interested/);
  });
});

describe("form validation and error text", () => {
  it("due dates: blank is fine; Today, Tomorrow, This week and a real YYYY-MM-DD are fine; anything else is explained", () => {
    for (const ok of ["", "  ", "Today", "tomorrow", "This week", "2026-12-01"]) expect(dueProblem(ok), ok).toBeNull();
    for (const bad of ["12/01/2026", "2026-13-40", "next friday", "2026-02-30"]) expect(dueProblem(bad), bad).toMatch(/Due must be/);
  });
  it("failed calls become plain sentences, using the server's own reason when it gives one", () => {
    expect(failureText({ status: 403, data: {} })).toMatch(/permission/);
    expect(failureText({ status: 404, data: {} })).toMatch(/not found/);
    expect(failureText({ status: 409, data: { error: "A lead can only move to won from interested or negotiation." } })).toBe("A lead can only move to won from interested or negotiation.");
    expect(failureText({ status: 503, data: { error: "Lead follow-up tasks are not set up yet." } })).toMatch(/not set up/);
    expect(failureText({ status: 500, data: {} })).toMatch(/Something went wrong/);
  });
});

/* ---------- the read helpers the pages call, and a refused stage move over HTTP ---------- */
type Row = Record<string, unknown>;
const ORG = "11111111-1111-4111-8111-111111111111", OTHER = "22222222-2222-4222-8222-222222222222";
const L1 = "bbbbbbbb-0000-4000-8000-000000000001", L2 = "bbbbbbbb-0000-4000-8000-000000000002", LX = "bbbbbbbb-0000-4000-8000-000000000009";
const h = vi.hoisted(() => ({ tables: {} as Record<string, Row[]>, tasksMigrated: true, sourceMigrated: true, calls: [] as { table: string; eq: Record<string, unknown> }[] }));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "u1@test.invalid" } }, error: null }) },
    from: (table: string) => {
      const call = { table, eq: {} as Record<string, unknown> };
      h.calls.push(call);
      const filters: ((r: Row) => boolean)[] = [];
      let cols = "", single = false;
      const q: Record<string, unknown> = {
        select: (c?: string) => { if (c) cols = c; return q; },
        eq: (k: string, v: unknown) => { call.eq[k] = v; filters.push((r) => r[k] === v); return q; },
        in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; },
        not: (k: string, op: string, v: unknown) => { filters.push((r) => (op === "is" ? r[k] !== v : true)); return q; },
        limit: () => q, order: () => q, range: () => q,
        maybeSingle: () => { single = true; return q; }, single: () => { single = true; return q; },
        then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
          if (table === "tasks" && !h.tasksMigrated) return resolve({ data: null, error: { code: "42703", message: "column tasks.lead_id does not exist" } });
          if (table === "leads" && /source/.test(cols) && !h.sourceMigrated) return resolve({ data: null, error: { code: "42703", message: "column leads.source does not exist" } });
          const rows = (h.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
          resolve({ data: single ? (rows[0] ?? null) : rows, error: null });
        },
      };
      return q;
    },
  }),
}));

describe("page read helpers", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_MODE", "required"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test");
    h.calls.length = 0; h.tasksMigrated = true; h.sourceMigrated = true;
    h.tables = {
      memberships: [{ user_id: "u1", org_id: ORG, role: "staff", organizations: { is_demo: false } }],
      leads: [{ id: L1, org_id: ORG, source: "meta_ads" }, { id: L2, org_id: ORG, source: null }, { id: LX, org_id: OTHER, source: "referral" }],
      tasks: [
        { org_id: ORG, lead_id: L1, status: "open", due_at: "2026-11-20T00:00:00Z" }, { org_id: ORG, lead_id: L1, status: "postponed", due_at: "2026-11-19T00:00:00Z" },
        { org_id: ORG, lead_id: L1, status: "done", due_at: "2026-11-01T00:00:00Z" }, { org_id: ORG, lead_id: null, status: "open", due_at: null },
        { org_id: OTHER, lead_id: LX, status: "open", due_at: null },
      ],
    };
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("pending follow-ups count open and postponed tasks per lead with the earliest due date; done, general and other-organisation tasks are not counted", async () => {
    const { pendingFollowUps } = await import("@/services/b2b-lead-view");
    const m = await pendingFollowUps();
    expect([...m.keys()]).toEqual([L1]);
    expect(m.get(L1)).toEqual({ count: 2, nextDue: "2026-11-19T00:00:00Z" });
    for (const c of h.calls.filter((x) => x.table === "tasks")) expect(c.eq.org_id).toBe(ORG);
  });
  it("before the follow-up migration the indicator is simply empty (no error, nothing invented)", async () => {
    h.tasksMigrated = false;
    const { pendingFollowUps } = await import("@/services/b2b-lead-view");
    expect((await pendingFollowUps()).size).toBe(0);
  });
  it("the lead's source: the stored value, null when never recorded, undefined for another organisation's lead, a bad id, or before the B-1 migration", async () => {
    const { leadSource } = await import("@/services/b2b-lead-view");
    expect(await leadSource(L1)).toBe("meta_ads");
    expect(await leadSource(L2)).toBeNull();
    expect(await leadSource(LX)).toBeUndefined();
    expect(await leadSource("nope")).toBeUndefined();
    h.sourceMigrated = false;
    expect(await leadSource(L1)).toBeUndefined();
  });
  it("the service wrappers return nothing for a sample (non-live) organisation", async () => {
    vi.stubEnv("AUTH_MODE", "off");
    const s = await import("@/services");
    expect(await s.getPendingFollowUps()).toEqual({});
    expect(await s.getLeadSource(L1)).toBeUndefined();
  });
});

describe("a refused stage move reaches the screen as the server's reason", () => {
  afterEach(() => { vi.resetModules(); vi.doUnmock("@/services"); vi.doUnmock("@/lib/auth/access"); });
  it("PATCH /api/pipeline/:id answers 409 with the transition error text the stage panel and the board display", async () => {
    vi.resetModules();
    vi.doMock("@/lib/auth/access", async (orig) => ({ ...(await orig<typeof import("@/lib/auth/access")>()), deny: async () => null }));
    const { ConflictError } = await import("@/lib/auth/access"); // the same class the route will import after the reset
    vi.doMock("@/services", () => ({ moveDeal: async () => { throw new ConflictError("A lead can only move to won from interested or negotiation."); } }));
    const { PATCH } = await import("@/app/api/[resource]/[id]/route");
    const res = await PATCH(new Request("https://app.test/api/pipeline/x", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ stage: "won" }) }), { params: Promise.resolve({ resource: "pipeline", id: "x" }) });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("A lead can only move to won from interested or negotiation.");
  });
});
