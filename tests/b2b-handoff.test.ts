/** B2B won-lead handoff (B-7): request parsing and text, then the live service and HTTP API against a fake client whose rpc stands in for the database functions.
 *  The real SQL (atomicity, duplicates, idempotency, tenant isolation) is proven in b2b-handoff-db.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitingText, customerDraft, parseHandoffInput, pendingText, toRpcArgs, type HandoffSummary } from "@/lib/b2b-handoff";

const C1 = "cccccccc-0000-4000-8000-000000000001", O1 = "dddddddd-0000-4000-8000-000000000001", LEAD = "bbbbbbbb-0000-4000-8000-000000000001";

describe("parseHandoffInput", () => {
  it("accepts every customer and order choice, and nothing at all (everything undecided)", () => {
    expect(parseHandoffInput({})).toEqual({ ok: true, value: { customer: null, order: null } });
    expect(parseHandoffInput({ customer: { mode: "link", id: C1 }, order: { mode: "none" } })).toEqual({ ok: true, value: { customer: { mode: "link", id: C1 }, order: { mode: "none" } } });
    expect(parseHandoffInput({ order: { mode: "link", id: O1 } })).toMatchObject({ ok: true, value: { order: { mode: "link", id: O1 } } });
    const r = parseHandoffInput({ customer: { mode: "create", name: "  Bluebell  ", email: "a@b.in", interests: ["x"] }, order: { mode: "create", total: "45000.5", lineItems: [{ sku: "A" }] } });
    expect(r).toMatchObject({ ok: true, value: { customer: { mode: "create", name: "Bluebell", email: "a@b.in", phone: null, interests: ["x"] }, order: { mode: "create", total: 45000.5, lineItems: [{ sku: "A" }] } } });
  });
  it("a new order without a usable total keeps total null (the database then leaves the handoff pending); it is never defaulted to an amount", () => {
    for (const total of [undefined, null, "", 0, "0"]) expect(parseHandoffInput({ order: { mode: "create", total } }), String(total)).toMatchObject({ ok: true, value: { order: { mode: "create", total: null, lineItems: [] } } });
  });
  it("refuses malformed choices with a reason", () => {
    const bad = [
      { customer: "x" }, { customer: { mode: "merge" } }, { customer: { mode: "link" } }, { customer: { mode: "link", id: "not-a-uuid" } }, { customer: { mode: "create" } }, { customer: { mode: "create", name: "   " } },
      { customer: { mode: "create", name: "x".repeat(201) } }, { order: { mode: "link", id: "1" } }, { order: { mode: "ship" } }, { order: { mode: "create", total: -5 } }, { order: { mode: "create", total: "abc" } },
      { order: { mode: "create", total: 1, lineItems: "no" } }, { order: { mode: "create", total: 1, orderedAt: "yesterday" } }, { order: { mode: "create", total: 99_999_999_999 } },
    ];
    for (const b of bad) { const r = parseHandoffInput(b); expect(r.ok, JSON.stringify(b)).toBe(false); }
    for (const b of [null, "x", [], 5]) expect(parseHandoffInput(b).ok).toBe(false);
  });
  it("organisation, lead, retailer, creator, status and channel in the body are ignored: they never reach the database arguments", () => {
    const r = parseHandoffInput({ org_id: "o", orgId: "o", lead_id: "l", retailer_id: "r", created_by: "u", status: "paid", channel: "amazon", customer: { mode: "link", id: C1, org_id: "other" }, order: { mode: "create", total: 5, status: "paid", channel: "amazon", customerId: "x", retailerId: "y" } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const args = toRpcArgs(r.value);
    expect(args.p_customer).toEqual({ mode: "link", id: C1 });
    expect(args.p_order).toEqual({ mode: "create", total: 5, lineItems: [] });
    expect(JSON.stringify(args)).not.toMatch(/paid|amazon|org|created_by|"x"|"y"/);
  });
});

describe("handoff text and drafts", () => {
  it("explains each pending reason and says nothing for none", () => {
    expect(pendingText("customer_not_chosen")).toMatch(/No customer is linked/);
    expect(pendingText("order_not_decided")).toMatch(/Decide about an order/);
    expect(pendingText("order_details_missing")).toMatch(/needs a total above zero.*No order was created/);
    expect(pendingText(null)).toBe("");
  });
  it("the new-customer draft comes from the retailer, drops 'Not recorded', and falls back to the business name", () => {
    expect(customerDraft({ business: "Aurelia", contact: "Asha Rao", email: "Not recorded", phone: " 98765 ", instagram: null, location: "Pune" })).toEqual({ name: "Asha Rao", email: null, phone: "98765", instagram: null, city: "Pune", interests: [] });
    expect(customerDraft({ business: "Aurelia", contact: "Not recorded", email: null, phone: null, instagram: null, location: null }).name).toBe("Aurelia");
  });
  it("the Orchestrator line only reports; it says a person must do each handoff", () => {
    const s = (awaiting: number, pending: number): HandoffSummary => ({ won_leads: awaiting + pending, completed: 0, pending, awaiting, handed_off_not_won: 0, corrected: 0, awaiting_leads: [] });
    expect(awaitingText(s(0, 0))).toBe("No won leads are waiting for a handoff.");
    expect(awaitingText(s(1, 0))).toBe("1 won lead is waiting for a customer/order handoff. A person has to do each one.");
    expect(awaitingText(s(3, 2))).toMatch(/3 won leads are waiting.*2 handoffs are pending/);
  });
});

/* ---------- service and API (fake client) ---------- */
const ORG = "11111111-1111-4111-8111-111111111111";
type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  role: "staff" as string | null, demo: false, tables: {} as Record<string, Row[]>,
  rpc: null as null | ((fn: string, args: Record<string, unknown>) => { data: unknown; error: unknown }), calls: [] as { fn: string; args: Record<string, unknown> }[], writes: 0,
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "u1@test.invalid" } }, error: null }) },
    from: (table: string) => {
      const filters: ((r: Row) => boolean)[] = []; let single = false;
      const q: Record<string, unknown> = {};
      for (const m of ["select", "order", "limit", "range", "not"]) q[m] = () => q;
      for (const m of ["insert", "update", "delete", "upsert"]) q[m] = () => { h.writes++; return q; };
      q.eq = (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; };
      q.in = (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; };
      q.single = q.maybeSingle = () => { single = true; return q; };
      q.then = (res: (v: unknown) => void) => {
        const all = table === "memberships" ? (h.role ? [{ user_id: "u1", org_id: ORG, role: h.role, organizations: { is_demo: h.demo } }] : []) : (h.tables[table] ?? []);
        const rows = all.filter((r) => filters.every((f) => f(r)));
        res({ data: single ? (rows[0] ?? null) : rows, error: null });
      };
      return q;
    },
    rpc: async (fn: string, args: Record<string, unknown>) => { h.calls.push({ fn, args }); return h.rpc ? h.rpc(fn, args) : { data: null, error: { code: "PGRST202", message: "function not found" } }; },
  }),
}));

const hdr = { host: "app.test", origin: "https://app.test", "content-type": "application/json" };
const url = `https://app.test/api/b2b/leads/${LEAD}/handoff`;
const P = { params: Promise.resolve({ id: LEAD }) };
const route = () => import("@/app/api/b2b/leads/[id]/handoff/route");
const get = async () => (await route()).GET(new Request(url, { headers: hdr }), P);
const post = async (body: unknown) => (await route()).POST(new Request(url, { method: "POST", headers: hdr, body: JSON.stringify(body) }), P);
const handoffRow = (o: Row = {}) => ({ id: "hhhhhhhh-0000-4000-8000-000000000001", org_id: ORG, lead_id: LEAD, retailer_id: "rrrrrrrr-0000-4000-8000-000000000001", customer_id: C1, customer_origin: "linked", order_id: null, order_origin: "none", status: "completed", pending_reason: null, created_by: "u1", created_at: "2026-11-18T10:00:00Z", completed_at: "2026-11-18T10:00:00Z", completed_by: "u1", voided_at: null, voided_by: null, void_reason: null, ...o });
const view = (handoff: unknown = null) => ({ lead: { id: LEAD, stage: "won", retailer_id: "rrrrrrrr-0000-4000-8000-000000000001" }, retailer: { id: "rrrrrrrr-0000-4000-8000-000000000001", business: "Aurelia", contact: "Asha", email: null, phone: null, instagram: null, location: "Pune" }, handoff, customers: [], orders: [] });

describe("B-7 handoff: service and API", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_MODE", "required"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test");
    h.role = "staff"; h.demo = false; h.calls.length = 0; h.writes = 0;
    h.tables = { customers: [{ id: C1, org_id: ORG, name: "Asha Rao", instagram: null, phone: null, email: null, city: "Pune", interests: [], created_at: "2026-11-01T00:00:00Z" }], orders: [] };
    h.rpc = (fn) => ({ data: fn === "lead_handoff_candidates" ? view() : { outcome: "created", handoff: handoffRow(), customer: null, order: null }, error: null });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("GET reads the candidates for the lead with the organisation from the session, and the linked customer through the existing customer reader", async () => {
    h.rpc = () => ({ data: view(handoffRow()), error: null });
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(h.calls).toEqual([{ fn: "lead_handoff_candidates", args: { p_org_id: ORG, p_lead_id: LEAD } }]);
    expect(body.handoff).toMatchObject({ status: "completed", customer_id: C1 });
    expect(body.linkedCustomer).toMatchObject({ id: C1, name: "Asha Rao" });
    expect(body.linkedOrder).toBeNull();
  });
  it("GET: a lead that is not in this organisation is 404; the sample demo is 404; the id must be a uuid", async () => {
    h.rpc = () => ({ data: null, error: null });
    expect((await get()).status).toBe(404);
    h.demo = true; h.calls.length = 0;
    expect((await get()).status).toBe(404);
    expect(h.calls).toHaveLength(0);
    h.demo = false;
    const r = await (await route()).GET(new Request(url, { headers: hdr }), { params: Promise.resolve({ id: "nope" }) });
    expect(r.status).toBe(404);
    expect(h.calls).toHaveLength(0);
  });
  it("POST sends only the parsed choices to one database call, and writes nothing itself (no table write from the app)", async () => {
    const res = await post({ org_id: "evil", customer: { mode: "link", id: C1 }, order: { mode: "none" } });
    expect(res.status).toBe(201);
    expect(h.calls).toEqual([{ fn: "complete_lead_handoff", args: { p_org_id: ORG, p_lead_id: LEAD, p_customer: { mode: "link", id: C1 }, p_order: { mode: "none" } } }]);
    expect(h.writes).toBe(0);
    expect((await res.json()).handoff.status).toBe("completed");
  });
  it("POST status: 201 when the handoff is created, 200 when updated or an identical retry", async () => {
    for (const [outcome, status] of [["created", 201], ["updated", 200], ["unchanged", 200]] as const) {
      h.rpc = () => ({ data: { outcome, handoff: handoffRow(), customer: null, order: null }, error: null });
      expect((await post({ customer: { mode: "link", id: C1 }, order: { mode: "none" } })).status, outcome).toBe(status);
    }
  });
  it("POST permissions: owner, admin, approver and staff may; a viewer may not, and nothing reaches the database", async () => {
    for (const role of ["owner", "admin", "approver", "staff"]) { h.role = role; expect((await post({})).status, role).toBe(201); }
    h.calls.length = 0; h.role = "viewer";
    expect((await post({})).status).toBe(403);
    h.role = null;
    expect((await post({})).status).toBeGreaterThanOrEqual(401);
    expect(h.calls).toHaveLength(0);
    h.role = "viewer";
    expect((await get()).status).toBe(200);              // a viewer may read
  });
  it("POST: the sample demo is 404 and a bad body is 400, with no database call", async () => {
    h.demo = true;
    expect((await post({})).status).toBe(404);
    h.demo = false;
    for (const b of [{ customer: { mode: "link", id: "x" } }, { order: { mode: "create", total: -1 } }, { customer: { mode: "create" } }]) expect((await post(b)).status, JSON.stringify(b)).toBe(400);
    expect(h.calls).toHaveLength(0);
  });
  it("a duplicate customer is a 409 that carries the matching ids, so the screen can offer to link instead", async () => {
    h.rpc = () => ({ data: null, error: { code: "P0001", message: "A matching customer already exists. Link it instead of creating a duplicate.", details: JSON.stringify([C1]) } });
    const res = await post({ customer: { mode: "create", name: "Asha" }, order: { mode: "none" } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "A matching customer already exists. Link it instead of creating a duplicate.", matches: [C1] });
  });
  it("other refusals the database explains are 409 with its words; a missing lead is 404; a missing migration is 503; a membership failure is 403", async () => {
    const run = async (error: unknown) => { h.rpc = () => ({ data: null, error }); return post({ customer: { mode: "link", id: C1 }, order: { mode: "none" } }); };
    const refused = await run({ code: "P0001", message: "This lead has already been handed off. A completed handoff cannot be changed." });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/already been handed off/);
    expect((await run({ code: "P0001", message: "Only a won lead can be handed off." })).status).toBe(409);
    expect((await run({ code: "P0001", message: "That lead does not exist in this organisation." })).status).toBe(404);
    for (const code of ["PGRST202", "42883", "42P01"]) { const r = await run({ code, message: "x" }); expect(r.status, code).toBe(503); expect((await r.json()).error).toMatch(/not set up yet/); }
    expect((await run({ code: "42501", message: "not authorized" })).status).toBe(403);
    expect((await run({ code: "23505", message: "duplicate key" })).status).toBe(409);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await run({ code: "XX000", message: "boom" })).status).toBe(500);
  });
  describe("correction endpoint", () => {
    const cUrl = `${url}/correct`;
    const correctRoute = () => import("@/app/api/b2b/leads/[id]/handoff/correct/route");
    const correct = async (body: unknown) => (await correctRoute()).POST(new Request(cUrl, { method: "POST", headers: hdr, body: JSON.stringify(body) }), P);
    it("owner and admin only: staff, approver and viewer are refused before the database is called", async () => {
      h.rpc = () => ({ data: { handoff: handoffRow({ voided_at: "2026-11-18T11:00:00Z", void_reason: "wrong" }) }, error: null });
      for (const role of ["staff", "approver", "viewer"]) { h.role = role; h.calls.length = 0; expect((await correct({ reason: "wrong" })).status, role).toBe(403); expect(h.calls).toHaveLength(0); }
      for (const role of ["owner", "admin"]) { h.role = role; expect((await correct({ reason: "wrong" })).status, role).toBe(200); }
    });
    it("needs a written reason (1 to 500 characters) and sends only the session organisation, the lead and the trimmed reason to one database call", async () => {
      h.role = "owner";
      h.rpc = () => ({ data: { handoff: handoffRow({ voided_at: "2026-11-18T11:00:00Z", void_reason: "Wrong buyer" }) }, error: null });
      for (const bad of [{}, { reason: "" }, { reason: "   " }, { reason: 5 }, { reason: "x".repeat(501) }]) expect((await correct(bad)).status).toBe(400);
      expect(h.calls).toHaveLength(0);
      const res = await correct({ reason: "  Wrong buyer  ", org_id: "evil" });
      expect(res.status).toBe(200);
      expect(h.calls).toEqual([{ fn: "correct_lead_handoff", args: { p_org_id: ORG, p_lead_id: LEAD, p_reason: "Wrong buyer" } }]);
      expect(h.writes).toBe(0);
      expect((await res.json()).handoff.void_reason).toBe("Wrong buyer");
    });
    it("a lead that is not in this organisation is 404, the demo is 404, a missing migration is 503, and a refused correction is not a 500", async () => {
      h.role = "owner";
      h.rpc = () => ({ data: null, error: { code: "P0001", message: "That lead does not exist in this organisation." } });
      expect((await correct({ reason: "x" })).status).toBe(404);
      h.rpc = () => ({ data: null, error: { code: "PGRST202", message: "function not found" } });
      expect((await correct({ reason: "x" })).status).toBe(503);
      h.rpc = () => ({ data: null, error: { code: "P0001", message: "This lead has no active handoff to correct." } });
      expect((await correct({ reason: "x" })).status).toBeLessThan(500);
      h.demo = true; h.calls.length = 0;
      expect((await correct({ reason: "x" })).status).toBe(404);
      expect(h.calls).toHaveLength(0);
    });
  });
  it("the Orchestrator and customer helpers never throw when the migration is missing: they report 'unknown'", async () => {
    const { liveHandoffSummary, liveHandoffsForCustomer } = await import("@/services/b2b-handoff");
    h.rpc = () => ({ data: null, error: { code: "PGRST202", message: "missing" } });
    expect(await liveHandoffSummary()).toBeNull();
    expect(await liveHandoffsForCustomer(C1)).toEqual([]);
    h.rpc = () => ({ data: { won_leads: 3, completed: 1, pending: 1, awaiting: 1, awaiting_leads: [] }, error: null });
    expect((await liveHandoffSummary())?.awaiting).toBe(1);
  });
});

describe("B-7 correction API", () => {
  const correctUrl = `${url}/correct`;
  const correct = async (body: unknown) => (await import("@/app/api/b2b/leads/[id]/handoff/correct/route")).POST(new Request(correctUrl, { method: "POST", headers: hdr, body: JSON.stringify(body) }), P);
  beforeEach(() => {
    vi.stubEnv("AUTH_MODE", "required"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test");
    h.role = "owner"; h.demo = false; h.calls.length = 0;
    h.rpc = () => ({ data: { handoff: handoffRow({ voided_at: "2026-11-18T12:00:00Z", void_reason: "wrong buyer", voided_by: "u1" }) }, error: null });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("only an owner or admin may correct; everyone else is refused before the database is called", async () => {
    for (const role of ["owner", "admin"]) { h.role = role; expect((await correct({ reason: "wrong buyer" })).status, role).toBe(200); }
    h.calls.length = 0;
    for (const role of ["approver", "staff", "viewer"]) { h.role = role; expect((await correct({ reason: "x" })).status, role).toBe(403); }
    expect(h.calls).toHaveLength(0);
  });
  it("sends the trimmed reason with the organisation from the session and the lead from the URL, and returns the corrected record", async () => {
    const res = await correct({ reason: "  wrong buyer  ", org_id: "evil", status: "completed" });
    expect(h.calls).toEqual([{ fn: "correct_lead_handoff", args: { p_org_id: ORG, p_lead_id: LEAD, p_reason: "wrong buyer" } }]);
    expect((await res.json()).handoff).toMatchObject({ void_reason: "wrong buyer" });
  });
  it("a reason is required: blank, missing, wrong type or over 500 characters is a 400 and nothing is called", async () => {
    for (const b of [{}, { reason: "" }, { reason: "   " }, { reason: 5 }, { reason: "x".repeat(501) }, null]) expect((await correct(b)).status, JSON.stringify(b)?.slice(0, 30)).toBe(400);
    expect(h.calls).toHaveLength(0);
  });
  it("no active handoff is a 409, a missing lead 404, a missing migration 503, the sample demo 404", async () => {
    h.rpc = () => ({ data: null, error: { code: "P0001", message: "This lead has no active handoff to correct." } });
    expect((await correct({ reason: "x" })).status).toBe(409);
    h.rpc = () => ({ data: null, error: { code: "P0001", message: "That lead does not exist in this organisation." } });
    expect((await correct({ reason: "x" })).status).toBe(404);
    h.rpc = () => ({ data: null, error: { code: "PGRST202", message: "missing" } });
    expect((await correct({ reason: "x" })).status).toBe(503);
    h.demo = true; h.calls.length = 0;
    expect((await correct({ reason: "x" })).status).toBe(404);
    expect(h.calls).toHaveLength(0);
  });
});
