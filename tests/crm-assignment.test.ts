/** CRM & Sales Operations: assigning tasks and lead owners, through the real route handlers and services, against a recording fake client.
 *  These tests prove the application rules (who may assign to whom, organisation scoping, validation, history). They do NOT prove Row Level Security;
 *  the database refuses the same writes independently (tests/rls.test.ts, docs/rls_live_check.sql). */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

type Row = Record<string, unknown>;
interface Call { table: string; op: string; eq: Row; payload?: Row }
const h = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]>, calls: [] as { table: string; op: string; eq: Record<string, unknown>; payload?: Record<string, unknown> }[] }));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "99999999-9999-4999-8999-999999999999", email: "u1@test.invalid", user_metadata: { full_name: "Uma Owner" } } }, error: null }) },
    rpc: async () => ({ data: null, error: null }),
    from: (table: string) => {
      const call: Call = { table, op: "select", eq: {} };
      h.calls.push(call);
      let single = false;
      const q: Record<string, unknown> = {
        select: () => q,
        insert: (payload: Row) => { call.op = "insert"; call.payload = payload; return q; },
        update: (payload: Row) => { call.op = "update"; call.payload = payload; return q; },
        eq: (k: string, v: unknown) => { call.eq[k] = v; return q; },
        not: () => q, gte: () => q, in: () => q, order: () => q, limit: () => q, range: () => q,
        single: () => { single = true; return q; },
        maybeSingle: () => { single = true; return q; },
        then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
          const all = h.tables[table] ?? [];
          const rows = call.op === "insert" ? [{ id: "new-1", ...call.payload }]
            : all.filter((r) => Object.entries(call.eq).every(([k, v]) => r[k] === v)).map((r) => (call.op === "update" ? { ...r, ...call.payload } : r));
          resolve({ data: single ? (rows[0] ?? null) : rows, error: null });
        },
      };
      return q;
    },
  }),
}));

import { PATCH as patchResource } from "@/app/api/[resource]/[id]/route";
import { PATCH as patchOwner } from "@/app/api/b2b/leads/[id]/owner/route";
import { getAssignableMembers } from "@/services";

const ORG = "11111111-1111-4111-8111-111111111111";
const U_ME = "99999999-9999-4999-8999-999999999999"; // the signed-in user (a real user id is always a UUID)
const U_COLLEAGUE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const U_STRANGER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"; // exists in the database, is NOT a member of this organisation
const T1 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const L1 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const L_OTHER = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const headers = { host: "app.test", origin: "https://app.test", "content-type": "application/json" };

const setRole = (role: string) => {
  h.tables.memberships = [
    { user_id: U_ME, org_id: ORG, role, organizations: { is_demo: false } },
    { user_id: U_COLLEAGUE, org_id: ORG, role: "staff" },
    { user_id: "someone-in-another-org", org_id: "other-org", role: "owner" },
  ];
};
beforeEach(() => {
  vi.stubEnv("AUTH_MODE", "required");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test");
  h.calls.length = 0;
  h.tables = {
    tasks: [{ id: T1, org_id: ORG, title: "Call the boutique", source: "Manual", due_at: null, priority: "high", status: "open", assignee_id: null, related_ref: null }],
    leads: [{ id: L1, org_id: ORG, retailer_id: "r1", stage: "new", owner_id: null }, { id: L_OTHER, org_id: "other-org", retailer_id: "r2", stage: "new", owner_id: null }],
    profiles: [{ id: U_ME, display_name: "Uma Owner" }, { id: U_COLLEAGUE, display_name: "Colin Colleague" }],
    agent_activity: [],
  };
  setRole("owner");
});
afterEach(() => { vi.unstubAllEnvs(); });

const patchTask = (body: unknown) => patchResource(new Request(`https://app.test/api/tasks/${T1}`, { method: "PATCH", headers, body: JSON.stringify(body) }), { params: Promise.resolve({ resource: "tasks", id: T1 }) });
const patchLeadOwner = (id: string, body: unknown) => patchOwner(new Request(`https://app.test/api/b2b/leads/${id}/owner`, { method: "PATCH", headers, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
const writes = () => h.calls.filter((c) => c.op !== "select");
const logged = () => h.calls.filter((c) => c.table === "agent_activity" && c.op === "insert").map((c) => (c.payload as { action: string }).action);

describe("who a person may assign work to", () => {
  it("an owner sees every member of their organisation (and nobody from another one), with themselves marked", async () => {
    const m = await getAssignableMembers();
    expect(m.map((x) => [x.id, x.name, x.isSelf])).toEqual([[U_ME, "Uma Owner", true], [U_COLLEAGUE, "Colin Colleague", false]]);
  });
  it("a staff member sees only themselves: the member list of an organisation is readable by owners and admins only", async () => {
    setRole("staff");
    expect((await getAssignableMembers()).map((x) => x.id)).toEqual([U_ME]);
  });
});

describe("tasks: assignment", () => {
  it("an owner can assign a task to a member: the person's id is stored, the name is returned, and the history says so", async () => {
    const res = await patchTask({ assigneeId: U_COLLEAGUE });
    expect(res.status).toBe(200);
    const upd = h.calls.find((c) => c.table === "tasks" && c.op === "update")!;
    expect(upd.eq).toMatchObject({ org_id: ORG, id: T1 });
    expect(upd.payload).toEqual({ assignee_id: U_COLLEAGUE });
    expect(await res.json()).toMatchObject({ id: T1, assignee: "Colin Colleague" });
    expect(logged()).toEqual(["Assigned the task “Call the boutique” to Colin Colleague"]);
  });

  it("assigning to yourself, and clearing the assignee, work for any writer", async () => {
    setRole("staff");
    expect((await patchTask({ assigneeId: U_ME })).status).toBe(200);
    expect(h.calls.find((c) => c.table === "tasks" && c.op === "update")!.payload).toEqual({ assignee_id: U_ME });
    h.calls.length = 0;
    expect((await patchTask({ assigneeId: null })).status).toBe(200);
    expect(h.calls.find((c) => c.table === "tasks" && c.op === "update")!.payload).toEqual({ assignee_id: null });
    expect(logged()).toEqual(["Unassigned the task “Call the boutique”"]);
  });

  it("a staff member cannot assign to a colleague (the server cannot verify membership for them), and nothing is written", async () => {
    setRole("staff");
    const res = await patchTask({ assigneeId: U_COLLEAGUE });
    expect(res.status).toBe(403);
    expect(writes()).toEqual([]);
  });

  it("an owner cannot assign to a person who is not a member of the organisation, and nothing is written", async () => {
    const res = await patchTask({ assigneeId: U_STRANGER });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/not a member/);
    expect(writes()).toEqual([]);
  });

  it("a malformed id, a number, or a free-text name is refused before anything is saved", async () => {
    expect((await patchTask({ assigneeId: "not-a-uuid" })).status).toBe(409);
    expect((await patchTask({ assigneeId: 42 })).status).toBe(400);
    expect((await patchTask({ assignee: "Anika" })).status).toBe(409);
    expect(writes()).toEqual([]);
  });

  it("a viewer cannot assign, and another organisation's task is not found", async () => {
    setRole("viewer");
    expect((await patchTask({ assigneeId: U_ME })).status).toBe(403);
    expect(writes()).toEqual([]);
    setRole("owner");
    h.tables.tasks[0].org_id = "other-org";
    expect((await patchTask({ assigneeId: U_ME })).status).toBe(404);
  });

  it("changing the status alone does not touch the assignee, and assigning does not change the status", async () => {
    await patchTask({ status: "done" });
    expect(h.calls.find((c) => c.table === "tasks" && c.op === "update")!.payload).toEqual({ status: "done" });
    h.calls.length = 0;
    await patchTask({ assigneeId: U_ME });
    expect(h.calls.find((c) => c.table === "tasks" && c.op === "update")!.payload).toEqual({ assignee_id: U_ME });
  });
});

describe("leads: owner", () => {
  it("an owner can set a lead's owner to a member; the lead is scoped to the organisation", async () => {
    const res = await patchLeadOwner(L1, { ownerId: U_COLLEAGUE });
    expect(res.status).toBe(200);
    const upd = h.calls.find((c) => c.table === "leads" && c.op === "update")!;
    expect(upd.eq).toMatchObject({ org_id: ORG, id: L1 });
    expect(upd.payload).toEqual({ owner_id: U_COLLEAGUE });
    expect(await res.json()).toEqual({ lead: { id: L1, owner: "Colin Colleague" } });
    expect(logged()).toEqual(["Assigned a lead to Colin Colleague"]);
  });
  it("a staff member can own a lead themselves or clear it, but not hand it to a colleague", async () => {
    setRole("staff");
    expect((await patchLeadOwner(L1, { ownerId: U_ME })).status).toBe(200);
    expect((await patchLeadOwner(L1, { ownerId: null })).status).toBe(200);
    h.calls.length = 0;
    expect((await patchLeadOwner(L1, { ownerId: U_COLLEAGUE })).status).toBe(403);
    expect(writes()).toEqual([]);
  });
  it("a non-member, a bad body, a viewer, another organisation's lead and a malformed id are all refused", async () => {
    expect((await patchLeadOwner(L1, { ownerId: U_STRANGER })).status).toBe(409);
    expect((await patchLeadOwner(L1, {})).status).toBe(400);
    expect((await patchLeadOwner(L1, { ownerId: 5 })).status).toBe(400);
    expect((await patchLeadOwner(L_OTHER, { ownerId: U_ME })).status).toBe(404);
    expect((await patchLeadOwner("nope", { ownerId: U_ME })).status).toBe(404);
    h.calls.length = 0;
    setRole("viewer");
    expect((await patchLeadOwner(L1, { ownerId: U_ME })).status).toBe(403);
    expect(writes()).toEqual([]);
  });
  it("a signed-in demo organisation has no leads to own: 404, nothing written", async () => {
    h.tables.memberships = [{ user_id: U_ME, org_id: ORG, role: "owner", organizations: { is_demo: true } }];
    h.calls.length = 0;
    expect((await patchLeadOwner(L1, { ownerId: U_ME })).status).toBe(404);
    expect(writes()).toEqual([]);
  });
});
