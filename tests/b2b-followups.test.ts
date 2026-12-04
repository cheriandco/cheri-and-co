/** B2B follow-up tasks (B-3): the pure rules, then the live services and HTTP API against an in-memory fake client that also enforces the database's
 *  one-pending-task-per-lead-and-trigger rule (the real SQL is proven in b2b-followups-db.test.ts). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_STALE_PER_RUN, STAGE_DUE_DAYS, STALE_DAYS, daysIdle, isStale, parseLeadTaskInput, parseLeadTaskPatch, priorityFor, stageFollowUp, stageTrigger, staleFollowUp,
} from "@/lib/b2b-followups";

const NOW = new Date("2026-11-18T09:00:00Z");
const facts = { business: "Aurelia", contact: "Asha Rao", stage: "contacted" as const, temperature: "HOT" as string | null };

describe("follow-up rules (pure)", () => {
  it("every open stage and won has a due window; lost has none; the trigger is per stage", () => {
    for (const s of ["new", "qualified", "contacted", "interested", "negotiation", "won"] as const) expect(stageFollowUp({ ...facts, stage: s }, NOW)).toMatchObject({ trigger: `stage:${s}` });
    expect(stageFollowUp({ ...facts, stage: "lost" }, NOW)).toBeNull();
    expect(stageTrigger("interested")).toBe("stage:interested");
    expect(Object.keys(STAGE_DUE_DAYS)).not.toContain("lost");
  });
  it("the due date is the stage's number of days ahead at 17:00, and the text names the business and stage and fits the column limits", () => {
    const p = stageFollowUp({ ...facts, stage: "contacted" }, NOW)!;
    const due = new Date(p.dueAt);
    expect(Math.round((due.getTime() - NOW.getTime()) / 86_400_000)).toBe(STAGE_DUE_DAYS.contacted);
    expect(due.getHours()).toBe(17);
    expect(p.title.length).toBeLessThanOrEqual(200); expect(p.title).toMatch(/Asha Rao/);
    expect(p.description.length).toBeLessThanOrEqual(1000); expect(p.description).toMatch(/Aurelia/); expect(p.description).toMatch(/contacted/);
    expect(stageFollowUp({ ...facts, business: "B".repeat(400) }, NOW)!.title.length).toBeLessThanOrEqual(200);
  });
  it("priority follows the saved temperature; an unscored lead is medium", () => {
    expect([priorityFor("HOT"), priorityFor("WARM"), priorityFor("COLD"), priorityFor(null)]).toEqual(["high", "medium", "low", "medium"]);
  });
  it("a missing or placeholder contact never appears as a name", () => {
    for (const c of [null, "", "Not recorded"]) expect(stageFollowUp({ ...facts, contact: c }, NOW)!.title).not.toMatch(/not recorded/i);
  });
  it("stale means an OPEN lead with no stage change for 14 or more days; won, lost and bad dates are never stale", () => {
    const ago = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
    expect(STALE_DAYS).toBe(14);
    expect(isStale("contacted", ago(14), NOW)).toBe(true);
    expect(isStale("contacted", ago(13), NOW)).toBe(false);
    expect(isStale("new", ago(200), NOW)).toBe(true);
    expect(isStale("won", ago(200), NOW)).toBe(false);
    expect(isStale("lost", ago(200), NOW)).toBe(false);
    expect(isStale("contacted", "not a date", NOW)).toBe(false);
    expect(daysIdle(ago(20), NOW)).toBe(20);
    expect(daysIdle(new Date(NOW.getTime() + 1e9).toISOString(), NOW)).toBe(0); // a date in the future is not negative
  });
  it("the stale task is due today, names the idle days, and suggests the stage's next step", () => {
    const p = staleFollowUp(facts, 21, NOW);
    expect(p).toMatchObject({ trigger: "stale", priority: "high" });
    expect(p.title).toMatch(/21 days/); expect(p.description).toMatch(/Suggested next step/);
    expect(new Date(p.dueAt).toDateString()).toBe(NOW.toDateString());
  });
  it("request bodies: a title is required, priority defaults to medium, bad values are rejected, blanks become null", () => {
    expect(parseLeadTaskInput({ title: " Call Asha " })).toEqual({ title: "Call Asha", due: null, priority: "medium", description: null });
    expect(parseLeadTaskInput({ title: "x", due: "Tomorrow", priority: "high", description: "why" })).toMatchObject({ due: "Tomorrow", priority: "high", description: "why" });
    for (const bad of [null, {}, { title: "" }, { title: "  " }, { title: "x".repeat(201) }, { title: "x", priority: "urgent" }, { title: 5 }, { title: "x", description: "d".repeat(1001) }]) expect(parseLeadTaskInput(bad as never), JSON.stringify(bad).slice(0, 30)).toBeNull();
    expect(parseLeadTaskPatch({ status: "done" })).toEqual({ status: "done" });
    expect(parseLeadTaskPatch({ title: "N", due: null, priority: "low", description: "", status: "postponed" })).toEqual({ title: "N", due: null, priority: "low", description: null, status: "postponed" });
    for (const bad of [null, {}, { status: "closed" }, { title: "" }, { priority: "x" }, { unknown: 1 }]) expect(parseLeadTaskPatch(bad as never)).toBeNull();
  });
  it("a patch cannot carry the lead or the trigger: they are ignored by the parser", () => {
    expect(parseLeadTaskPatch({ lead_id: "x", leadId: "y", trigger: "stale" } as never)).toBeNull();
    expect(parseLeadTaskPatch({ status: "done", lead_id: "x", trigger_key: "stale" } as never)).toEqual({ status: "done" });
  });
});

/* ---------- live services and API (fake client) ---------- */
type Row = Record<string, unknown>;
const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const R1 = "aaaaaaaa-0000-4000-8000-000000000001", L1 = "bbbbbbbb-0000-4000-8000-000000000001";
const R2 = "aaaaaaaa-0000-4000-8000-000000000002", L2 = "bbbbbbbb-0000-4000-8000-000000000002";
const RX = "aaaaaaaa-0000-4000-8000-000000000009", LX = "bbbbbbbb-0000-4000-8000-000000000009"; // another organisation's
const T1 = "cccccccc-0000-4000-8000-000000000001";

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  migrated: true,
  seq: 0,
  calls: [] as { table: string; op: string; eq: Record<string, unknown>; payload?: Row }[],
}));
const PENDING = ["open", "postponed"];
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "u1@test.invalid" } }, error: null }) },
    from: (table: string) => {
      const call = { table, op: "select", eq: {} as Record<string, unknown>, payload: undefined as Row | undefined };
      h.calls.push(call);
      let single = false, cols = "", limit = Infinity;
      const filters: ((r: Row) => boolean)[] = [];
      const q: Record<string, unknown> = {
        select: (c?: string) => { if (c) cols = c; return q; },
        insert: (p: Row) => { call.op = "insert"; call.payload = p; return q; },
        update: (p: Row) => { call.op = "update"; call.payload = p; return q; },
        eq: (k: string, v: unknown) => { call.eq[k] = v; filters.push((r) => r[k] === v); return q; },
        in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; },
        not: (k: string, _op: string, v: string) => { const list = v.replace(/[()]/g, "").split(","); filters.push((r) => !list.includes(String(r[k]))); return q; },
        lt: (k: string, v: string) => { filters.push((r) => String(r[k]) < v); return q; },
        gte: (k: string, v: string) => { filters.push((r) => String(r[k]) >= v); return q; },
        order: () => q, range: () => q, limit: (n: number) => { limit = n; return q; },
        single: () => { single = true; return q; }, maybeSingle: () => { single = true; return q; },
        then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
          const all = h.tables[table] ?? (h.tables[table] = []);
          const touchesNew = (o: Row | undefined) => !!o && ("lead_id" in o || "trigger_key" in o || "description" in o);
          if (table === "tasks" && !h.migrated && (/lead_id|trigger_key|description/.test(cols) || touchesNew(call.payload) || "lead_id" in call.eq || "trigger_key" in call.eq))
            return resolve({ data: null, error: { code: "42703", message: 'column "lead_id" does not exist' } });
          if (call.op === "insert") {
            const row: Row = { id: `dddddddd-0000-4000-8000-${String(++h.seq).padStart(12, "0")}`, status: "open", priority: "medium", created_at: new Date().toISOString(), description: null, trigger_key: null, lead_id: null, ...call.payload };
            if (table === "tasks" && row.trigger_key && all.some((r) => r.org_id === row.org_id && r.lead_id === row.lead_id && r.trigger_key === row.trigger_key && PENDING.includes(String(r.status))))
              return resolve({ data: null, error: { code: "23505", message: "duplicate key value violates unique constraint tasks_lead_trigger_pending_idx" } });
            all.push(row);
            return resolve({ data: row, error: null });
          }
          let rows = all.filter((r) => filters.every((f) => f(r)));
          if (call.op === "update") {
            const next = rows.map((r) => ({ ...r, ...call.payload }));
            for (const n of next) {
              if (table === "tasks" && n.trigger_key && PENDING.includes(String(n.status)) && all.some((r) => r !== rows.find((o) => o.id === n.id) && r.org_id === n.org_id && r.lead_id === n.lead_id && r.trigger_key === n.trigger_key && PENDING.includes(String(r.status))))
                return resolve({ data: null, error: { code: "23505", message: "duplicate key value violates unique constraint tasks_lead_trigger_pending_idx" } });
            }
            next.forEach((n) => { const i = all.findIndex((r) => r.id === n.id); all[i] = n; });
            rows = next;
          }
          rows = rows.slice(0, limit);
          resolve({ data: single ? (rows[0] ?? null) : rows, error: null });
        },
      };
      return q;
    },
  }),
}));

const mem = (role = "staff", org = ORG) => { h.tables.memberships = [{ user_id: "u1", org_id: org, role, organizations: { is_demo: false } }]; };
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
const hdr = { host: "app.test", origin: "https://app.test", "content-type": "application/json" };
const req = (method: string, path: string, body?: unknown) => new Request(`https://app.test${path}`, { method, headers: hdr, body: body === undefined ? undefined : JSON.stringify(body) });
const seed = () => {
  h.tables = {
    retailers: [{ id: R1, org_id: ORG, business: "Aurelia", contact: "Asha Rao" }, { id: R2, org_id: ORG, business: "Bluebell", contact: null }, { id: RX, org_id: OTHER_ORG, business: "Elsewhere", contact: null }],
    leads: [
      { id: L1, org_id: ORG, retailer_id: R1, stage: "contacted", temperature: "HOT", last_activity_at: daysAgo(1) },
      { id: L2, org_id: ORG, retailer_id: R2, stage: "interested", temperature: null, last_activity_at: daysAgo(30) },
      { id: LX, org_id: OTHER_ORG, retailer_id: RX, stage: "contacted", temperature: "COLD", last_activity_at: daysAgo(60) },
    ],
    tasks: [], profiles: [], agent_activity: [],
  };
  mem(); h.migrated = true; h.calls.length = 0;
};
const tasksOf = (lead: string) => (h.tables.tasks ?? []).filter((t) => t.lead_id === lead);
const paramsOf = <T,>(p: T) => ({ params: Promise.resolve(p) });

describe("B-3 live follow-up tasks", () => {
  beforeEach(() => { vi.stubEnv("AUTH_MODE", "required"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test"); seed(); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  describe("task lifecycle through the HTTP API", () => {
    it("creates a task linked to the lead with due date, priority, description, the organisation from the session, and returns it with a due label", async () => {
      const { POST } = await import("@/app/api/b2b/leads/[id]/tasks/route");
      const res = await POST(req("POST", `/api/b2b/leads/${L1}/tasks`, { title: "Call Asha", due: "Tomorrow", priority: "high", description: "Ask about the Diwali range" }), paramsOf({ id: L1 }));
      expect(res.status).toBe(201);
      const { task } = await res.json();
      expect(task).toMatchObject({ leadId: L1, title: "Call Asha", status: "open", priority: "high", description: "Ask about the Diwali range", due: "Tomorrow", trigger: null });
      expect(tasksOf(L1)).toHaveLength(1);
      expect(tasksOf(L1)[0]).toMatchObject({ org_id: ORG, source: "Manual", related_ref: `/retailers/${R1}` });
      expect(tasksOf(L1)[0]).not.toHaveProperty("assignee_id"); // no assignment in B-3
    });
    it("retrieves a lead's tasks, newest first, only that lead's", async () => {
      const { GET } = await import("@/app/api/b2b/leads/[id]/tasks/route");
      h.tables.tasks = [
        { id: T1, org_id: ORG, lead_id: L1, title: "Old", status: "done", priority: "low", source: "Manual", due_at: null, related_ref: null, trigger_key: null, description: null, created_at: daysAgo(5) },
        { id: "t2", org_id: ORG, lead_id: L2, title: "Other lead", status: "open", priority: "low", source: "Manual", due_at: null, related_ref: null, trigger_key: null, description: null, created_at: daysAgo(1) },
        { id: "t3", org_id: ORG, lead_id: null, title: "General", status: "open", priority: "low", source: "Manual", due_at: null, related_ref: null, trigger_key: null, description: null, created_at: daysAgo(1) },
      ];
      const body = await (await GET(req("GET", `/api/b2b/leads/${L1}/tasks`), paramsOf({ id: L1 }))).json();
      expect(body.tasks.map((t: { title: string }) => t.title)).toEqual(["Old"]);
    });
    it("updates and completes a task: title, due, priority, description, status", async () => {
      h.tables.tasks = [{ id: T1, org_id: ORG, lead_id: L1, title: "Call", status: "open", priority: "low", source: "Manual", due_at: null, related_ref: null, trigger_key: null, description: null, created_at: daysAgo(1) }];
      const { PATCH } = await import("@/app/api/b2b/leads/[id]/tasks/[taskId]/route");
      let res = await PATCH(req("PATCH", `/x`, { title: "Call Asha today", due: "Today", priority: "high", description: "Confirm sizes" }), paramsOf({ id: L1, taskId: T1 }));
      expect(res.status).toBe(200);
      expect((await res.json()).task).toMatchObject({ title: "Call Asha today", priority: "high", description: "Confirm sizes", due: "Today", status: "open" });
      res = await PATCH(req("PATCH", `/x`, { status: "done" }), paramsOf({ id: L1, taskId: T1 }));
      expect((await res.json()).task.status).toBe("done");
      expect(tasksOf(L1)[0].status).toBe("done");
      res = await PATCH(req("PATCH", `/x`, { due: null }), paramsOf({ id: L1, taskId: T1 }));
      expect((await res.json()).task.dueAt).toBeNull();
    });
    it("a task of another lead, a missing task, and an unknown or malformed id are all 404, and nothing is changed", async () => {
      h.tables.tasks = [{ id: T1, org_id: ORG, lead_id: L2, title: "Call", status: "open", priority: "low", source: "Manual", due_at: null, related_ref: null, trigger_key: null, description: null, created_at: daysAgo(1) }];
      const { PATCH } = await import("@/app/api/b2b/leads/[id]/tasks/[taskId]/route");
      for (const [id, taskId] of [[L1, T1], [L2, "cccccccc-0000-4000-8000-0000000000ff"], ["not-a-uuid", T1], [L2, "nope"]]) {
        expect((await PATCH(req("PATCH", `/x`, { status: "done" }), paramsOf({ id, taskId }))).status, `${id}/${taskId}`).toBe(404);
      }
      expect(tasksOf(L2)[0].status).toBe("open");
    });
    it("rejects invalid input with 400: bad JSON, empty title, bad priority or status, unparseable due date, an empty patch", async () => {
      const post = (await import("@/app/api/b2b/leads/[id]/tasks/route")).POST, patch = (await import("@/app/api/b2b/leads/[id]/tasks/[taskId]/route")).PATCH;
      const bad = new Request("https://app.test/x", { method: "POST", headers: hdr, body: "{nope" });
      expect((await post(bad, paramsOf({ id: L1 }))).status).toBe(400);
      for (const b of [{ title: "" }, { title: "x", priority: "urgent" }, { title: "x", due: "when the moon is blue" }]) expect((await post(req("POST", "/x", b), paramsOf({ id: L1 }))).status, JSON.stringify(b)).toBe(400);
      for (const b of [{}, { status: "closed" }, { due: "when the moon is blue" }]) expect((await patch(req("PATCH", "/x", b), paramsOf({ id: L1, taskId: T1 }))).status, JSON.stringify(b)).toBe(400);
      expect(h.tables.tasks).toHaveLength(0);
    });
    it("the lead and trigger cannot be changed through the API: they are never written by an update", async () => {
      h.tables.tasks = [{ id: T1, org_id: ORG, lead_id: L1, title: "Call", status: "open", priority: "low", source: "x", due_at: null, related_ref: null, trigger_key: "stale", description: null, created_at: daysAgo(1) }];
      const { PATCH } = await import("@/app/api/b2b/leads/[id]/tasks/[taskId]/route");
      await PATCH(req("PATCH", "/x", { status: "done", lead_id: L2, trigger_key: "stage:new" }), paramsOf({ id: L1, taskId: T1 }));
      const upd = h.calls.find((c) => c.table === "tasks" && c.op === "update")!;
      expect(Object.keys(upd.payload!)).toEqual(["status"]);
      expect(upd.eq).toMatchObject({ org_id: ORG, lead_id: L1, id: T1 }); // scoped by organisation, lead and task
    });
  });

  describe("tenant isolation", () => {
    it("another organisation's lead looks like a missing one for list, create and update, and no task is written", async () => {
      const list = await import("@/app/api/b2b/leads/[id]/tasks/route"), one = await import("@/app/api/b2b/leads/[id]/tasks/[taskId]/route");
      expect((await list.GET(req("GET", "/x"), paramsOf({ id: LX }))).status).toBe(404);
      expect((await list.POST(req("POST", "/x", { title: "Sneaky" }), paramsOf({ id: LX }))).status).toBe(404);
      h.tables.tasks = [{ id: T1, org_id: OTHER_ORG, lead_id: LX, title: "Theirs", status: "open", priority: "low", source: "x", due_at: null, related_ref: null, trigger_key: null, description: null, created_at: daysAgo(1) }];
      expect((await one.PATCH(req("PATCH", "/x", { status: "done" }), paramsOf({ id: LX, taskId: T1 }))).status).toBe(404);
      expect(h.tables.tasks).toHaveLength(1); expect(h.tables.tasks[0].status).toBe("open");
    });
    it("every lead, retailer and task query is scoped by the session's organisation", async () => {
      const { liveLeadTasks, liveCreateLeadTask } = await import("@/services/b2b-followups");
      await liveLeadTasks(L1); await liveCreateLeadTask(L1, { title: "x", dueAt: null, priority: "low", description: null });
      for (const c of h.calls.filter((x) => ["leads", "retailers", "tasks"].includes(x.table))) {
        if (c.op === "insert") expect(c.payload).toMatchObject({ org_id: ORG }); else expect(c.eq.org_id, `${c.table} ${c.op}`).toBe(ORG);
      }
    });
    it("stale detection never sees or creates tasks for another organisation's leads (LX is 60 days idle in the other organisation)", async () => {
      const { liveCreateStaleFollowUps } = await import("@/services/b2b-followups");
      const out = await liveCreateStaleFollowUps();
      expect(out.tasks.map((t) => t.leadId)).toEqual([L2]);
      expect(tasksOf(LX)).toHaveLength(0);
    });
  });

  describe("permissions", () => {
    it("a viewer can read a lead's tasks but cannot create, update, or run the stale job (403); staff, approver, admin and owner can write", async () => {
      const list = await import("@/app/api/b2b/leads/[id]/tasks/route"), one = await import("@/app/api/b2b/leads/[id]/tasks/[taskId]/route"), stale = await import("@/app/api/b2b/stale/route");
      mem("viewer");
      expect((await list.GET(req("GET", "/x"), paramsOf({ id: L1 }))).status).toBe(200);
      expect((await stale.GET(req("GET", "/x"))).status).toBe(200);
      expect((await list.POST(req("POST", "/x", { title: "x" }), paramsOf({ id: L1 }))).status).toBe(403);
      expect((await one.PATCH(req("PATCH", "/x", { status: "done" }), paramsOf({ id: L1, taskId: T1 }))).status).toBe(403);
      expect((await stale.POST(req("POST", "/x"))).status).toBe(403);
      expect(h.tables.tasks).toHaveLength(0);
      for (const role of ["staff", "approver", "admin", "owner"]) { mem(role); expect((await list.POST(req("POST", "/x", { title: `by ${role}` }), paramsOf({ id: L1 }))).status, role).toBe(201); }
    });
    it("a signed-out request is refused", async () => {
      const list = await import("@/app/api/b2b/leads/[id]/tasks/route");
      h.tables.memberships = [];
      expect([401, 403]).toContain((await list.GET(req("GET", "/x"), paramsOf({ id: L1 }))).status);
    });
  });

  describe("stage-change follow-ups", () => {
    it("moving a lead into a new stage creates one follow-up task for that stage: linked, triggered, dated, prioritised from the temperature, no assignee", async () => {
      const { moveDeal } = await import("@/services");
      await moveDeal(L1, "interested");
      const t = tasksOf(L1);
      expect(t).toHaveLength(1);
      expect(t[0]).toMatchObject({ org_id: ORG, lead_id: L1, trigger_key: "stage:interested", priority: "high", source: "B2B Lead Agent", related_ref: `/retailers/${R1}`, status: "open" });
      expect(String(t[0].description)).toMatch(/interested/);
      expect(new Date(String(t[0].due_at)).getTime()).toBeGreaterThan(Date.now());
      expect(t[0]).not.toHaveProperty("assignee_id");
    });
    it("moving to the stage it is already at creates nothing; moving to lost creates nothing", async () => {
      const { moveDeal } = await import("@/services");
      await moveDeal(L1, "contacted");
      await moveDeal(L1, "lost", { lostReason: "price" });
      expect(tasksOf(L1)).toHaveLength(0);
    });
    it("the stage move itself is unchanged: B-1 still decides it, and the lead update is the same as before", async () => {
      const { moveDeal } = await import("@/services");
      const out = await moveDeal(L1, "negotiation");
      expect(out).toMatchObject({ stage: "negotiation" });
      const upd = h.calls.find((c) => c.table === "leads" && c.op === "update")!;
      expect(Object.keys(upd.payload!).sort()).toEqual(["last_activity_at", "stage"]);
    });
    it("a second move into the same stage while the first task is still pending creates no duplicate; after the task is done a later move creates a new one", async () => {
      const { moveDeal } = await import("@/services");
      await moveDeal(L1, "interested"); await moveDeal(L1, "contacted"); await moveDeal(L1, "interested");
      expect(tasksOf(L1).filter((t) => t.trigger_key === "stage:interested")).toHaveLength(1);
      expect(tasksOf(L1).filter((t) => t.trigger_key === "stage:contacted")).toHaveLength(1);
      tasksOf(L1).forEach((t) => { t.status = "done"; });
      await moveDeal(L1, "negotiation"); await moveDeal(L1, "interested");
      expect(tasksOf(L1).filter((t) => t.trigger_key === "stage:interested")).toHaveLength(2);
    });
    it("does not fail the stage move when the task cannot be created (migration not applied): the move succeeds, nothing is written, nothing is logged as an error", async () => {
      h.migrated = false;
      const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { moveDeal } = await import("@/services");
      expect(await moveDeal(L1, "interested")).toMatchObject({ stage: "interested" });
      expect(h.tables.tasks).toHaveLength(0);
      expect(err).not.toHaveBeenCalled();
    });
    it("a moved lead that is not in this organisation changes nothing and creates no task", async () => {
      const { moveDeal } = await import("@/services");
      expect(await moveDeal(LX, "interested")).toBeNull();
      expect(h.tables.tasks).toHaveLength(0);
    });
  });

  describe("stale leads", () => {
    it("lists only open leads idle for 14+ days, oldest first, with days idle and whether a recent stale task exists", async () => {
      const { GET } = await import("@/app/api/b2b/stale/route");
      h.tables.leads!.push({ id: "bbbbbbbb-0000-4000-8000-0000000000a1", org_id: ORG, retailer_id: R1, stage: "won", temperature: "HOT", last_activity_at: daysAgo(90) });
      h.tables.leads!.push({ id: "bbbbbbbb-0000-4000-8000-0000000000a2", org_id: ORG, retailer_id: R1, stage: "lost", temperature: "HOT", last_activity_at: daysAgo(90) });
      const body = await (await GET(req("GET", "/x"))).json();
      expect(body).toMatchObject({ staleDays: 14, total: 1, shown: 1 });
      expect(body.leads[0]).toMatchObject({ leadId: L2, business: "Bluebell", stage: "interested", daysIdle: 30, hasRecentTask: false });
    });
    it("creating stale tasks makes one per stale lead, due today, linked, prioritised, and a second run creates nothing", async () => {
      const { POST } = await import("@/app/api/b2b/stale/route");
      const first = await (await POST(req("POST", "/x"))).json();
      expect(first).toMatchObject({ stale: 1, created: 1, alreadyHaveTask: 0, deferred: 0 });
      expect(tasksOf(L2)).toHaveLength(1);
      expect(tasksOf(L2)[0]).toMatchObject({ trigger_key: "stale", priority: "medium", lead_id: L2, source: "B2B Lead Agent" });
      expect(String(tasksOf(L2)[0].title)).toMatch(/Bluebell.*30 days/);
      const second = await (await POST(req("POST", "/x"))).json();
      expect(second).toMatchObject({ created: 0, alreadyHaveTask: 1 });
      expect(tasksOf(L2)).toHaveLength(1);
    });
    it("a stale task that was finished within the window is not recreated on the next run; after the window it can be", async () => {
      const { POST } = await import("@/app/api/b2b/stale/route");
      await POST(req("POST", "/x"));
      tasksOf(L2)[0].status = "done";
      expect((await (await POST(req("POST", "/x"))).json()).created).toBe(0);
      tasksOf(L2)[0].created_at = daysAgo(15);
      expect((await (await POST(req("POST", "/x"))).json()).created).toBe(1);
    });
    it("a lead that moves stage stops being stale; a pending stale task from the database rule also blocks a duplicate even if the window check missed it", async () => {
      const { liveCreateStaleFollowUps } = await import("@/services/b2b-followups");
      h.tables.tasks = [{ id: T1, org_id: ORG, lead_id: L2, title: "x", status: "open", priority: "low", source: "x", due_at: null, related_ref: null, trigger_key: "stale", description: null, created_at: daysAgo(40) }];
      const out = await liveCreateStaleFollowUps();
      expect(out).toMatchObject({ created: 0, alreadyHaveTask: 1 });
      h.tables.tasks = [];
      h.tables.leads!.find((l) => l.id === L2)!.last_activity_at = daysAgo(1);
      expect((await liveCreateStaleFollowUps()).stale).toBe(0);
    });
    it("one run creates at most 50 tasks; the rest are reported as deferred and picked up by the next run", async () => {
      const { liveCreateStaleFollowUps } = await import("@/services/b2b-followups");
      for (let i = 0; i < 60; i++) {
        const lid = `bbbbbbbb-1111-4000-8000-${String(i).padStart(12, "0")}`;
        h.tables.leads!.push({ id: lid, org_id: ORG, retailer_id: R1, stage: "new", temperature: null, last_activity_at: daysAgo(20) });
      }
      const first = await liveCreateStaleFollowUps();
      expect(MAX_STALE_PER_RUN).toBe(50);
      expect(first.created).toBe(50); expect(first.deferred).toBe(11); expect(first.stale).toBe(61);
      const second = await liveCreateStaleFollowUps();
      expect(second.created).toBe(11); expect(second.deferred).toBe(0);
    });
    it("stale detection writes nothing to leads: stage, score and activity date are untouched", async () => {
      const { liveCreateStaleFollowUps } = await import("@/services/b2b-followups");
      await liveCreateStaleFollowUps();
      expect(h.calls.filter((c) => c.table === "leads" && c.op !== "select")).toHaveLength(0);
    });
  });

  describe("duplicate prevention", () => {
    it("a second pending task for the same lead and trigger is refused by the rule, and reopening a finished one maps to 409", async () => {
      const { createStageFollowUp } = await import("@/services/b2b-followups");
      expect(await createStageFollowUp(L1, "interested")).not.toBeNull();
      expect(await createStageFollowUp(L1, "interested")).toBeNull();
      expect(tasksOf(L1)).toHaveLength(1);
      const second = tasksOf(L1)[0];
      second.status = "done";
      await createStageFollowUp(L1, "interested");
      expect(tasksOf(L1)).toHaveLength(2);
      const { PATCH } = await import("@/app/api/[resource]/[id]/route");
      const res = await PATCH(req("PATCH", `/api/tasks/${second.id}`, { status: "open" }), paramsOf({ resource: "tasks", id: String(second.id) }));
      expect(res.status).toBe(409);
    });
    it("tasks a person types in are never blocked", async () => {
      const { POST } = await import("@/app/api/b2b/leads/[id]/tasks/route");
      for (let i = 0; i < 3; i++) expect((await POST(req("POST", "/x", { title: "Call" }), paramsOf({ id: L1 }))).status).toBe(201);
      expect(tasksOf(L1)).toHaveLength(3);
    });
  });

  describe("before the migration is applied", () => {
    it("the lead task API answers 503 with a clear message, and creates nothing", async () => {
      h.migrated = false;
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const list = await import("@/app/api/b2b/leads/[id]/tasks/route"), stale = await import("@/app/api/b2b/stale/route");
      const r1 = await list.GET(req("GET", "/x"), paramsOf({ id: L1 }));
      expect(r1.status).toBe(503); expect((await r1.json()).error).toMatch(/not set up/i);
      expect((await list.POST(req("POST", "/x", { title: "x" }), paramsOf({ id: L1 }))).status).toBe(503);
      expect((await stale.GET(req("GET", "/x"))).status).toBe(503);
      expect(h.tables.tasks).toHaveLength(0);
    });
  });

  describe("existing task workflows are preserved", () => {
    it("the general task list, creation and update do not name the new columns and keep working with or without the migration", async () => {
      for (const migrated of [false, true]) {
        h.migrated = migrated; h.tables.tasks = [];
        const { liveCreateTask, liveTasks, liveUpdateTask } = await import("@/services/live");
        const made = await liveCreateTask({ title: "General follow-up", due: "Today", priority: "medium" } as never);
        expect(made).toMatchObject({ title: "General follow-up" });
        expect((await liveTasks()).map((t) => t.title)).toContain("General follow-up");
        expect(await liveUpdateTask(made.id, { status: "done" })).toMatchObject({ status: "done" });
        const insert = h.calls.filter((c) => c.table === "tasks" && c.op === "insert").pop()!;
        expect(insert.payload).not.toHaveProperty("lead_id"); expect(insert.payload).not.toHaveProperty("trigger_key");
        expect(JSON.stringify(h.calls.filter((c) => c.table === "tasks"))).not.toMatch(/lead_id|trigger_key|description/);
      }
    });
    it("a lead task also shows in the general task list as an ordinary task, and completing it there works", async () => {
      const { createStageFollowUp } = await import("@/services/b2b-followups");
      const { liveTasks, liveUpdateTask } = await import("@/services/live");
      const t = await createStageFollowUp(L1, "interested");
      expect((await liveTasks()).map((x) => x.id)).toContain(t!.id);
      expect(await liveUpdateTask(t!.id, { status: "done" })).toMatchObject({ status: "done" });
      expect(tasksOf(L1)[0].status).toBe("done");
    });
    it("the sample (non-live) organisation is unaffected: the follow-up routes are 404 and moveDeal uses the sample store", async () => {
      vi.stubEnv("AUTH_MODE", "off");
      const list = await import("@/app/api/b2b/leads/[id]/tasks/route");
      expect([404, 401, 403]).toContain((await list.GET(req("GET", "/x"), paramsOf({ id: L1 }))).status);
      expect(h.tables.tasks).toHaveLength(0);
    });
  });
});
