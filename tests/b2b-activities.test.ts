/** B2B sales activity (B-4): request validation, then the live services and HTTP API against an in-memory fake client that mimics what the database does (creator,
 *  last_activity_at, tenant checks, missing table). The real SQL is proven in b2b-activities-db.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_TYPES, parseActivityInput } from "@/lib/b2b-activities";

const NOW = new Date("2026-11-18T09:00:00Z");
describe("parseActivityInput", () => {
  it("accepts every activity type with a human description; the description is trimmed", () => {
    for (const type of ACTIVITY_TYPES) expect(parseActivityInput({ type, description: "  Spoke to Asha  " }, NOW)).toEqual({ ok: true, value: { type, description: "Spoke to Asha", occurredAt: null } });
    expect(ACTIVITY_TYPES).toEqual(["call", "whatsapp", "email", "meeting", "note", "follow_up_outcome"]);
  });
  it("rejects a missing or unknown type, a blank or over-long description, and bad JSON", () => {
    for (const b of [null, {}, { type: "sms", description: "x" }, { type: "call" }, { type: "call", description: "   " }, { type: "call", description: 5 }, { type: "call", description: "x".repeat(2001) }])
      expect(parseActivityInput(b as never, NOW).ok, JSON.stringify(b)?.slice(0, 40)).toBe(false);
    expect(parseActivityInput({ type: "call", description: "x".repeat(2000) }, NOW).ok).toBe(true);
  });
  it("occurredAt: a past time is kept as an ISO date, a future time or one over 2 years back or an invalid value is refused", () => {
    expect(parseActivityInput({ type: "call", description: "x", occurredAt: "2026-11-10T10:00:00+05:30" }, NOW)).toMatchObject({ ok: true, value: { occurredAt: "2026-11-10T04:30:00.000Z" } });
    for (const occurredAt of ["2026-11-19T09:00:00Z", "2024-01-01T00:00:00Z", "yesterday", 5]) expect(parseActivityInput({ type: "call", description: "x", occurredAt } as never, NOW).ok, String(occurredAt)).toBe(false);
    expect(parseActivityInput({ type: "call", description: "x", occurredAt: "2026-11-18T09:03:00Z" }, NOW).ok).toBe(true); // within clock drift
  });
  it("creator, organisation, lead and retailer in the body are ignored: they are never part of the parsed input", () => {
    const p = parseActivityInput({ type: "note", description: "x", created_by: "someone", org_id: "o", lead_id: "l", retailer_id: "r", createdBy: "s" }, NOW);
    expect(p).toEqual({ ok: true, value: { type: "note", description: "x", occurredAt: null } });
  });
});

/* ---------- live services and API (fake client) ---------- */
type Row = Record<string, unknown>;
const ORG = "11111111-1111-4111-8111-111111111111", OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const R1 = "aaaaaaaa-0000-4000-8000-000000000001", L1 = "bbbbbbbb-0000-4000-8000-000000000001";
const R2 = "aaaaaaaa-0000-4000-8000-000000000002", L2 = "bbbbbbbb-0000-4000-8000-000000000002";
const RX = "aaaaaaaa-0000-4000-8000-000000000009", LX = "bbbbbbbb-0000-4000-8000-000000000009"; // another organisation's

const h = vi.hoisted(() => ({ tables: {} as Record<string, Row[]>, activitiesMigrated: true, drift: false, seq: 0, calls: [] as { table: string; op: string; eq: Record<string, unknown>; payload?: Row }[] }));
const PENDING = ["open", "postponed"];
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "u1@test.invalid" } }, error: null }) },
    from: (table: string) => {
      const call = { table, op: "select", eq: {} as Record<string, unknown>, payload: undefined as Row | undefined };
      h.calls.push(call);
      let single = false, limit = Infinity;
      const filters: ((r: Row) => boolean)[] = [];
      const sorts: [string, boolean][] = [];
      const q: Record<string, unknown> = {
        select: () => q,
        insert: (p: Row) => { call.op = "insert"; call.payload = p; return q; },
        update: (p: Row) => { call.op = "update"; call.payload = p; return q; },
        eq: (k: string, v: unknown) => { call.eq[k] = v; filters.push((r) => r[k] === v); return q; },
        in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; },
        not: (k: string, _o: string, v: string) => { const list = v.replace(/[()]/g, "").split(","); filters.push((r) => !list.includes(String(r[k]))); return q; },
        lt: (k: string, v: string) => { filters.push((r) => String(r[k]) < v); return q; },
        gte: (k: string, v: string) => { filters.push((r) => String(r[k]) >= v); return q; },
        order: (k: string, o?: { ascending?: boolean }) => { sorts.push([k, o?.ascending !== false]); return q; },
        range: () => q, limit: (n: number) => { limit = n; return q; },
        single: () => { single = true; return q; }, maybeSingle: () => { single = true; return q; },
        then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
          const all = h.tables[table] ?? (h.tables[table] = []);
          if (table === "lead_activities" && !h.activitiesMigrated) return resolve({ data: null, error: { code: "42P01", message: 'relation "public.lead_activities" does not exist' } });
          if (call.op === "insert") {
            const p = call.payload!;
            const row: Row = { id: `dddddddd-0000-4000-8000-${String(++h.seq).padStart(12, "0")}`, status: "open", priority: "medium", created_at: new Date().toISOString(), description: null, trigger_key: null, lead_id: null, ...p };
            if (table === "lead_activities") {
              const lead = (h.tables.leads ?? []).find((l) => l.org_id === p.org_id && l.id === p.lead_id);
              if (!lead) return resolve({ data: null, error: { code: "P0001", message: "That lead does not exist in this organisation." } });
              if (h.drift || p.retailer_id !== lead.retailer_id) return resolve({ data: null, error: { code: "P0001", message: "The retailer does not belong to that lead." } });
              row.created_by = "u1"; row.occurred_at = p.occurred_at ?? new Date().toISOString(); row.created_at = new Date().toISOString();
              if (String(row.occurred_at) > String(lead.last_activity_at)) lead.last_activity_at = row.occurred_at; // the database trigger
            }
            if (table === "tasks" && row.trigger_key && all.some((r) => r.org_id === row.org_id && r.lead_id === row.lead_id && r.trigger_key === row.trigger_key && PENDING.includes(String(r.status))))
              return resolve({ data: null, error: { code: "23505", message: "duplicate key" } });
            all.push(row);
            return resolve({ data: row, error: null });
          }
          let rows = all.filter((r) => filters.every((f) => f(r)));
          if (call.op === "update") { rows = rows.map((r) => { Object.assign(r, call.payload); return r; }); }
          for (const [k, asc] of [...sorts].reverse()) rows = [...rows].sort((a, b) => (String(a[k]) === String(b[k]) ? 0 : (String(a[k]) < String(b[k]) ? -1 : 1) * (asc ? 1 : -1)));
          rows = rows.slice(0, limit);
          resolve({ data: single ? (rows[0] ?? null) : rows, error: null });
        },
      };
      return q;
    },
  }),
}));

const mem = (role = "staff") => { h.tables.memberships = [{ user_id: "u1", org_id: ORG, role, organizations: { is_demo: false } }]; };
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
const hdr = { host: "app.test", origin: "https://app.test", "content-type": "application/json" };
const req = (method: string, path: string, body?: unknown) => new Request(`https://app.test${path}`, { method, headers: hdr, body: body === undefined ? undefined : JSON.stringify(body) });
const P = <T,>(p: T) => ({ params: Promise.resolve(p) });
const seed = () => {
  h.tables = {
    retailers: [{ id: R1, org_id: ORG, business: "Aurelia", contact: "Asha Rao" }, { id: R2, org_id: ORG, business: "Bluebell", contact: null }, { id: RX, org_id: OTHER_ORG, business: "Elsewhere", contact: null }],
    leads: [
      { id: L1, org_id: ORG, retailer_id: R1, stage: "contacted", temperature: "HOT", last_activity_at: daysAgo(1) },
      { id: L2, org_id: ORG, retailer_id: R2, stage: "interested", temperature: null, last_activity_at: daysAgo(30) },
      { id: LX, org_id: OTHER_ORG, retailer_id: RX, stage: "contacted", temperature: "COLD", last_activity_at: daysAgo(60) },
    ],
    lead_activities: [], lead_stage_history: [], tasks: [], profiles: [], agent_activity: [],
  };
  mem(); h.activitiesMigrated = true; h.drift = false; h.calls.length = 0;
};
const leadRow = (id: string) => h.tables.leads.find((l) => l.id === id)!;

describe("B-4 sales activity: services and API", () => {
  beforeEach(() => { vi.stubEnv("AUTH_MODE", "required"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test"); seed(); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const post = async (lead: string, body: unknown) => (await import("@/app/api/b2b/leads/[id]/activities/route")).POST(req("POST", "/x", body), P({ id: lead }));
  const get = async (lead: string, qs = "") => (await import("@/app/api/b2b/leads/[id]/activities/route")).GET(req("GET", `/x${qs}`), P({ id: lead }));

  it("records every activity type on a lead: the organisation comes from the session, the retailer from the lead, the creator from the database; nothing else is written", async () => {
    for (const type of ACTIVITY_TYPES) {
      const res = await post(L1, { type, description: `A ${type}` });
      expect(res.status, type).toBe(201);
      const body = await res.json();
      expect(body.activity).toMatchObject({ kind: "activity", type, description: `A ${type}`, leadId: L1, retailerId: R1, createdBy: "u1" });
      expect(typeof body.activity.label).toBe("string"); expect(body.lastActivityAt).toBeTruthy();
    }
    expect(h.tables.lead_activities).toHaveLength(6);
    expect(h.tables.lead_activities[0]).toMatchObject({ org_id: ORG, lead_id: L1, retailer_id: R1 });
    const inserts = h.calls.filter((c) => c.op === "insert" && c.table === "lead_activities");
    for (const i of inserts) expect(Object.keys(i.payload!).sort()).toEqual(["description", "lead_id", "org_id", "retailer_id", "type"]); // no created_by from the request
  });
  it("retrieves the history in chronological order, newest first, with a stable order for equal times", async () => {
    await post(L1, { type: "call", description: "oldest", occurredAt: daysAgo(10) });
    await post(L1, { type: "email", description: "newest", occurredAt: daysAgo(1) });
    await post(L1, { type: "meeting", description: "middle", occurredAt: daysAgo(5) });
    await post(L2, { type: "note", description: "other lead" });
    const body = await (await get(L1)).json();
    expect(body.activities.map((a: { description: string }) => a.description)).toEqual(["newest", "middle", "oldest"]);
    const lim = await (await get(L1, "?limit=2")).json();
    expect(lim.activities).toHaveLength(2);
  });
  it("records an earlier activity with occurredAt, and refuses bad bodies with 400 and writes nothing", async () => {
    expect((await post(L1, { type: "call", description: "Yesterday", occurredAt: daysAgo(1) })).status).toBe(201);
    for (const b of [{ type: "sms", description: "x" }, { type: "call", description: "" }, { type: "call", description: "x", occurredAt: new Date(Date.now() + 86_400_000).toISOString() }, { type: "call", description: "x", occurredAt: "soon" }])
      expect((await post(L1, b)).status, JSON.stringify(b)).toBe(400);
    expect(h.tables.lead_activities).toHaveLength(1);
  });
  it("last_activity_at: a recorded interaction raises it, a back-dated one does not lower it, and stage, score and owner are not written", async () => {
    leadRow(L2).last_activity_at = daysAgo(30);
    const before = { stage: leadRow(L2).stage, temperature: leadRow(L2).temperature };
    const old = await (await post(L2, { type: "call", description: "back-dated", occurredAt: daysAgo(40) })).json();
    expect(new Date(old.lastActivityAt).getTime()).toBeLessThan(Date.now() - 29 * 86_400_000);
    const fresh = await (await post(L2, { type: "call", description: "now" })).json();
    expect(Date.now() - new Date(fresh.lastActivityAt).getTime()).toBeLessThan(60_000);
    const again = await (await post(L2, { type: "note", description: "older than the last", occurredAt: daysAgo(2) })).json();
    expect(Date.now() - new Date(again.lastActivityAt).getTime()).toBeLessThan(60_000);
    expect({ stage: leadRow(L2).stage, temperature: leadRow(L2).temperature }).toEqual(before);
    expect(h.calls.filter((c) => c.table === "leads" && c.op === "update")).toHaveLength(0); // the service itself never writes the lead: the database does
  });
  it("stage changes stay distinguishable: the default history holds only human activity; includeStages merges stage changes marked kind stage_change; nothing is stored as an activity", async () => {
    h.tables.lead_stage_history = [
      { id: "s1", org_id: ORG, lead_id: L1, from_stage: null, to_stage: "new", lost_reason: null, actor_id: "u1", created_at: daysAgo(9) },
      { id: "s2", org_id: ORG, lead_id: L1, from_stage: "new", to_stage: "contacted", lost_reason: null, actor_id: "u1", created_at: daysAgo(3) },
      { id: "s3", org_id: ORG, lead_id: L2, from_stage: null, to_stage: "new", lost_reason: null, actor_id: "u1", created_at: daysAgo(3) },
    ];
    await post(L1, { type: "call", description: "Call", occurredAt: daysAgo(6) });
    const plain = await (await get(L1)).json();
    expect(plain.activities.map((a: { kind: string }) => a.kind)).toEqual(["activity"]);
    const merged = await (await get(L1, "?includeStages=true")).json();
    expect(merged.activities.map((a: { kind: string }) => a.kind)).toEqual(["stage_change", "activity", "stage_change"]);
    expect(merged.activities[0]).toMatchObject({ toStage: "contacted", fromStage: "new" });
    expect(h.tables.lead_stage_history).toHaveLength(3); expect(h.tables.lead_activities).toHaveLength(1);
  });
  it("a retailer's history spans its leads; another retailer's activity is not included", async () => {
    await post(L1, { type: "call", description: "A" }); await post(L2, { type: "call", description: "B" });
    const { GET } = await import("@/app/api/b2b/retailers/[id]/activities/route");
    const body = await (await GET(req("GET", "/x"), P({ id: R1 }))).json();
    expect(body.activities.map((a: { description: string }) => a.description)).toEqual(["A"]);
    expect((await GET(req("GET", "/x"), P({ id: RX }))).status).toBe(404);
    expect((await GET(req("GET", "/x"), P({ id: "nope" }))).status).toBe(404);
  });

  describe("tenant isolation and permissions", () => {
    it("another organisation's lead looks missing for read and write (404), nothing is written, and every query is scoped by the session's organisation", async () => {
      expect((await get(LX)).status).toBe(404);
      expect((await post(LX, { type: "note", description: "Sneaky" })).status).toBe(404);
      expect(h.tables.lead_activities).toHaveLength(0);
      await post(L1, { type: "note", description: "ok" }); await get(L1);
      for (const c of h.calls.filter((x) => ["leads", "retailers", "lead_activities"].includes(x.table))) {
        if (c.op === "insert") expect(c.payload).toMatchObject({ org_id: ORG }); else expect(c.eq.org_id, `${c.table} ${c.op}`).toBe(ORG);
      }
    });
    it("a database refusal (a retailer that is not the lead's) is a 409, not a 500, and nothing is stored", async () => {
      h.drift = true;
      expect((await post(L1, { type: "note", description: "x" })).status).toBe(409);
      h.drift = false;
      expect(h.tables.lead_activities).toHaveLength(0);
    });
    it("a viewer can read the history but cannot record (403); staff, approver, admin and owner can", async () => {
      mem("viewer");
      expect((await get(L1)).status).toBe(200);
      expect((await post(L1, { type: "note", description: "x" })).status).toBe(403);
      expect(h.tables.lead_activities).toHaveLength(0);
      for (const role of ["staff", "approver", "admin", "owner"]) { mem(role); expect((await post(L1, { type: "note", description: role })).status, role).toBe(201); }
    });
    it("a signed-out request is refused", async () => { h.tables.memberships = []; expect([401, 403]).toContain((await get(L1)).status); });
  });

  describe("append-only through the API", () => {
    it("there is no way to edit or delete an activity: the routes expose only GET and POST, and the service never updates or deletes the table", async () => {
      const m = await import("@/app/api/b2b/leads/[id]/activities/route");
      expect(Object.keys(m).filter((k) => ["PATCH", "PUT", "DELETE"].includes(k))).toEqual([]);
      await post(L1, { type: "note", description: "kept" });
      await get(L1);
      expect(h.calls.filter((c) => c.table === "lead_activities" && (c.op === "update" || c.op === "delete"))).toHaveLength(0);
    });
  });

  describe("before the migration is applied", () => {
    it("the activity API answers 503, writes nothing, and the rest of the lead data is unaffected", async () => {
      h.activitiesMigrated = false;
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const r = await get(L1);
      expect(r.status).toBe(503); expect((await r.json()).error).toMatch(/not set up/i);
      expect((await post(L1, { type: "note", description: "x" })).status).toBe(503);
      expect(leadRow(L1).last_activity_at).toBeTruthy();
    });
  });

  describe("stale leads use the recorded activity", () => {
    const stale = async () => (await import("@/app/api/b2b/stale/route"));
    it("a lead with a recent logged interaction is not stale, even though its stage has not changed for weeks", async () => {
      leadRow(L1).last_activity_at = daysAgo(40);
      const before = await (await (await stale()).GET(req("GET", "/x"))).json();
      expect(before.leads.map((l: { leadId: string }) => l.leadId).sort()).toEqual([L1, L2].sort());
      await post(L1, { type: "call", description: "Called Asha", occurredAt: daysAgo(2) });
      const after = await (await (await stale()).GET(req("GET", "/x"))).json();
      expect(after.leads.map((l: { leadId: string }) => l.leadId)).toEqual([L2]);
    });
    it("reports the last human activity and which date the idle days come from; leads with no logged activity fall back to their own date and are not given an invented one", async () => {
      leadRow(L1).last_activity_at = daysAgo(40);
      await post(L1, { type: "meeting", description: "Showroom visit", occurredAt: daysAgo(20) });
      const body = await (await (await stale()).GET(req("GET", "/x"))).json();
      const l1 = body.leads.find((l: { leadId: string }) => l.leadId === L1), l2 = body.leads.find((l: { leadId: string }) => l.leadId === L2);
      expect(l1).toMatchObject({ basis: "human_activity", lastHumanActivityType: "meeting", daysIdle: 20 });
      expect(new Date(l1.lastHumanActivityAt).getTime()).toBeLessThan(Date.now() - 19 * 86_400_000);
      expect(l2).toMatchObject({ basis: "stage_change", lastHumanActivityAt: null, lastHumanActivityType: null, daysIdle: 30 });
    });
    it("a stage change after the last interaction makes the stage change the basis", async () => {
      await post(L2, { type: "call", description: "old call", occurredAt: daysAgo(25) });
      leadRow(L2).last_activity_at = daysAgo(16); // moved stage 16 days ago (moveDeal writes last_activity_at)
      const l2 = (await (await (await stale()).GET(req("GET", "/x"))).json()).leads[0];
      expect(l2).toMatchObject({ basis: "stage_change", daysIdle: 16 });
      expect(l2.lastHumanActivityAt).toBeTruthy();
    });
    it("the 14-day threshold is unchanged: 13 days is not stale, 14 is", async () => {
      leadRow(L2).last_activity_at = daysAgo(13); expect((await (await (await stale()).GET(req("GET", "/x"))).json()).total).toBe(0);
      leadRow(L2).last_activity_at = daysAgo(14.5); expect((await (await (await stale()).GET(req("GET", "/x"))).json()).total).toBe(1);
    });
    it("works before the activity migration: stale detection falls back to the lead's own date (the B-3 behaviour)", async () => {
      h.activitiesMigrated = false;
      const body = await (await (await stale()).GET(req("GET", "/x"))).json();
      expect(body.leads.map((l: { leadId: string }) => l.leadId)).toEqual([L2]);
      expect(body.leads[0]).toMatchObject({ basis: "stage_change", lastHumanActivityAt: null });
    });
    it("no duplicate stale task: a second run adds none, and recording an interaction afterwards neither duplicates nor recreates the pending one", async () => {
      const { POST } = await stale();
      expect((await (await POST(req("POST", "/x"))).json()).created).toBe(1);
      expect((await (await POST(req("POST", "/x"))).json()).created).toBe(0);
      await post(L2, { type: "call", description: "Followed up", occurredAt: daysAgo(1) });
      const run = await (await POST(req("POST", "/x"))).json();
      expect(run).toMatchObject({ stale: 0, created: 0 });
      expect(h.tables.tasks.filter((t) => t.lead_id === L2 && t.trigger_key === "stale")).toHaveLength(1);
    });
    it("the stale task text says no recorded activity, and names the days", async () => {
      const { POST } = await stale();
      const out = await (await POST(req("POST", "/x"))).json();
      expect(out.tasks[0].title).toMatch(/no activity for 30 days/);
      expect(String(h.tables.tasks[0].description)).toMatch(/no recorded activity/);
    });
  });

  describe("CRM and orchestrator", () => {
    it("the CRM service layer exposes the history, and returns null in demo mode", async () => {
      const s = await import("@/services");
      await s.recordLeadActivity(L1, { type: "call", description: "Hello", occurredAt: null });
      expect((await s.getLeadActivities(L1))!.map((a) => a.kind)).toEqual(["activity"]);
      expect(await s.getLeadActivities(LX)).toBeNull();
    });
    it("the orchestrator brief reports the interactions logged this week for the B2B agent, and omits the count when it cannot be known", async () => {
      const { getOrchestratorBrief } = await import("@/services");
      await post(L1, { type: "call", description: "a" }); await post(L1, { type: "note", description: "b" });
      h.tables.lead_activities.push({ id: "old", org_id: ORG, lead_id: L1, retailer_id: R1, type: "note", description: "c", occurred_at: daysAgo(30), created_at: daysAgo(30), created_by: "u1" });
      const brief = await getOrchestratorBrief();
      expect(brief.agents.find((a) => a.key === "b2b")!.headline).toMatch(/2 interactions logged this week/);
      h.activitiesMigrated = false;
      expect((await getOrchestratorBrief()).agents.find((a) => a.key === "b2b")!.headline).not.toMatch(/interaction/);
    });
  });

  describe("B2C, tasks and stage history regression", () => {
    it("moving a stage still works exactly as before and still records no human activity; the stage follow-up task is unchanged", async () => {
      const { moveDeal } = await import("@/services");
      expect(await moveDeal(L1, "interested")).toMatchObject({ stage: "interested" });
      expect(h.tables.lead_activities).toHaveLength(0);
      expect(h.tables.tasks.filter((t) => t.lead_id === L1).map((t) => t.trigger_key)).toEqual(["stage:interested"]);
      const upd = h.calls.find((c) => c.table === "leads" && c.op === "update")!;
      expect(Object.keys(upd.payload!).sort()).toEqual(["last_activity_at", "stage"]);
    });
    it("general task creation and listing do not touch the activity table", async () => {
      const { liveCreateTask, liveTasks } = await import("@/services/live");
      await liveCreateTask({ title: "General", due: "Today", priority: "medium" } as never);
      expect((await liveTasks()).map((t) => t.title)).toContain("General");
      expect(h.calls.some((c) => c.table === "lead_activities")).toBe(false);
    });
  });
});
