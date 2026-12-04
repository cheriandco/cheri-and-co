/** B2B live scoring (B-2): the pure rule, then its persistence through the live services (fake client: proves the application logic) and its consistency with the
 *  database's own score/temperature rule from B-1 (real migration SQL in PGlite). */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JEWELLERY_CATEGORY, METRO_LOCATION, UNNAMED_CONTACT, qualificationFactors, temperatureFor } from "@/lib/agent-logic";
import { scoreRetailer } from "@/lib/b2b-scoring";
import { retailers as sampleRetailers } from "@/mocks/data";

describe("scoreRetailer: the rule", () => {
  const full = { category: "Fashion jewellery boutique", location: "Pune", contact: "Asha Rao", instagram: "@aurelia" };
  it("a fully recorded, fitting retailer earns every measurable point: 80 of 80, scaled to 100 (HOT)", () => {
    const s = scoreRetailer(full);
    expect(s).toMatchObject({ earned: 80, maximum: 80, score: 100, temperature: "HOT" });
    expect(s.factors.map((f) => [f.label, f.earned])).toEqual([["Category fit", 30], ["Location", 20], ["Instagram presence", 15], ["Named contact", 15], ["Recent engagement", 0]]);
  });
  it("nothing recorded scores 0 (COLD): an unknown is never a positive, and the same for the app's 'Not recorded' placeholder, blanks and nulls", () => {
    for (const empty of [{}, { category: null, location: null, contact: null, instagram: null }, { category: "", location: "  ", contact: "Not recorded", instagram: "not recorded" }]) {
      expect(scoreRetailer(empty)).toMatchObject({ score: 0, temperature: "COLD", earned: 0 });
    }
  });
  it("recent engagement cannot be measured from stored data: it is shown as unavailable, earns nothing and is not in the maximum", () => {
    const e = scoreRetailer(full).factors.find((f) => f.label === "Recent engagement")!;
    expect(e).toMatchObject({ ok: false, measurable: false, earned: 0, points: 20 });
    expect(e.note).toMatch(/not available/i);
    expect(scoreRetailer(full).maximum).toBe(80);
  });
  it("each factor earns exactly its existing points, and only when the saved detail supports it", () => {
    expect(scoreRetailer({ category: "Boutique" }).earned).toBe(30);
    expect(scoreRetailer({ category: "Electronics shop" }).earned).toBe(0); // recorded but not a fit
    expect(scoreRetailer({ location: "Mumbai" }).earned).toBe(20);
    expect(scoreRetailer({ location: "Nashik" }).earned).toBe(0); // a smaller city: no points, no penalty beyond that
    expect(scoreRetailer({ instagram: "aurelia.studio" }).earned).toBe(15); // a handle with or without the @
    expect(scoreRetailer({ contact: "Asha Rao" }).earned).toBe(15);
    expect(scoreRetailer({ contact: "To be confirmed" }).earned).toBe(0);
    expect(scoreRetailer({ contact: "unknown" }).earned).toBe(0);
  });
  it("missing details lower the score rather than being skipped (the maximum does not shrink when a detail is missing)", () => {
    expect(scoreRetailer({ category: "Boutique", location: "Pune" })).toMatchObject({ earned: 50, maximum: 80, score: 63 });
    expect(scoreRetailer({ location: "Pune" })).toMatchObject({ score: 25, temperature: "COLD" }); // a lone strong signal is not hot
  });
  it("every combination of the four details: the score is round(earned/80*100), 0 to 100, and the temperature is the existing thresholds", () => {
    const seen = new Set<number>();
    for (let m = 0; m < 16; m++) {
      const s = scoreRetailer({
        category: m & 1 ? "Gift boutique" : "Hardware", location: m & 2 ? "Delhi" : "Nashik", instagram: m & 4 ? "@x" : null, contact: m & 8 ? "Ravi" : "To be confirmed",
      });
      const earned = (m & 1 ? 30 : 0) + (m & 2 ? 20 : 0) + (m & 4 ? 15 : 0) + (m & 8 ? 15 : 0);
      expect(s.earned).toBe(earned);
      expect(s.score).toBe(Math.round((earned / 80) * 100));
      expect(s.score).toBeGreaterThanOrEqual(0); expect(s.score).toBeLessThanOrEqual(100);
      expect(s.temperature).toBe(temperatureFor(s.score));
      seen.add(s.score);
    }
    // the distinct scores the four details can give, worked out here independently of the implementation
    const sums = new Set<number>();
    for (let m = 0; m < 16; m++) sums.add((m & 1 ? 30 : 0) + (m & 2 ? 20 : 0) + (m & 4 ? 15 : 0) + (m & 8 ? 15 : 0));
    expect([...seen].sort((x, y) => x - y)).toEqual([...sums].sort((x, y) => x - y).map((e) => Math.round((e / 80) * 100)));
  });
  it("temperature boundaries: 75 is HOT, 74 is WARM, 55 is WARM, 54 is COLD (the existing thresholds), and the reachable scores sit on the right sides", () => {
    expect([temperatureFor(75), temperatureFor(74), temperatureFor(55), temperatureFor(54), temperatureFor(0), temperatureFor(100)]).toEqual(["HOT", "WARM", "WARM", "COLD", "COLD", "HOT"]);
    // 60 of 80 = exactly 75 -> HOT; 45 of 80 = 56 -> WARM; 40 of 80 = 50 -> COLD; 50 of 80 = 63 -> WARM
    expect(scoreRetailer({ category: "Boutique", instagram: "@x", contact: "Asha" })).toMatchObject({ score: 75, temperature: "HOT" });
    expect(scoreRetailer({ category: "Boutique", location: "Pune", contact: "Asha" })).toMatchObject({ earned: 65, score: 81, temperature: "HOT" });
    expect(scoreRetailer({ location: "Pune", instagram: "@x", contact: "Asha" })).toMatchObject({ earned: 50, score: 63, temperature: "WARM" });
    expect(scoreRetailer({ category: "Boutique", instagram: "@x" })).toMatchObject({ earned: 45, score: 56, temperature: "WARM" });
    expect(scoreRetailer({ location: "Pune", instagram: "@x" })).toMatchObject({ earned: 35, score: 44, temperature: "COLD" });
  });
  it("is deterministic and does not depend on stage, dates, notes, email, phone or website", () => {
    expect(scoreRetailer(full)).toEqual(scoreRetailer({ ...full }));
    expect(scoreRetailer({ ...full, ...({ qualification: "Great", email: "a@b.com", phone: "1", website: "https://x", stage: "won", score: 3 } as object) })).toEqual(scoreRetailer(full));
  });
  it("reuses the existing rubric: the same patterns and the same factor points as the sample qualification factors", () => {
    expect(JEWELLERY_CATEGORY.test("Concept store")).toBe(true); expect(METRO_LOCATION.test("Bengaluru")).toBe(true); expect(UNNAMED_CONTACT.test("To be confirmed")).toBe(true);
    const sample = qualificationFactors(sampleRetailers[0]);
    const live = scoreRetailer({ category: sampleRetailers[0].category, location: sampleRetailers[0].location, contact: sampleRetailers[0].contact, instagram: sampleRetailers[0].instagram }).factors;
    expect(live.map((f) => [f.label, f.points])).toEqual(sample.map((f) => [f.label, f.points]));
    for (const l of live.filter((f) => f.measurable)) expect(l.ok, l.label).toBe(sample.find((f) => f.label === l.label)!.ok);
  });
});

/* ---------- persistence through the live services (fake client) ---------- */
type Row = Record<string, unknown>;
const ORG = "11111111-1111-4111-8111-111111111111";
const R1 = "aaaaaaaa-0000-4000-8000-000000000001", L1 = "bbbbbbbb-0000-4000-8000-000000000001";
const h = vi.hoisted(() => ({
  tables: {} as Record<string, { [k: string]: unknown }[]>,
  calls: [] as { table: string; op: string; eq: Record<string, unknown>; payload?: Record<string, unknown> }[],
  rpcCalls: [] as { fn: string; args: Record<string, unknown> }[],
  rpcResult: { data: null, error: null } as { data: unknown; error: { code?: string; message: string } | null },
  updateError: null as null | { code?: string; message: string },
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "u1@test.invalid" } }, error: null }) },
    rpc: async (fn: string, args: Record<string, unknown>) => { h.rpcCalls.push({ fn, args }); return h.rpcResult; },
    from: (table: string) => {
      const call = { table, op: "select", eq: {} as Record<string, unknown>, payload: undefined as Record<string, unknown> | undefined };
      h.calls.push(call);
      let single = false;
      const q: Record<string, unknown> = {
        select: () => q,
        insert: (p: Row) => { call.op = "insert"; call.payload = p; return q; },
        update: (p: Row) => { call.op = "update"; call.payload = p; return q; },
        eq: (k: string, v: unknown) => { call.eq[k] = v; return q; },
        in: () => q, order: () => q, limit: () => q, range: () => q,
        single: () => { single = true; return q; }, maybeSingle: () => { single = true; return q; },
        then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
          if (call.op === "update" && h.updateError && table === "leads") return resolve({ data: null, error: h.updateError });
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

const retailerRow = (o: Row = {}) => ({ id: R1, org_id: ORG, business: "Aurelia", location: "Pune", category: "Boutique", contact: "Asha Rao", email: null, phone: null, instagram: "@aurelia", website: null, qualification: null, created_at: "2026-11-01T00:00:00Z", ...o });
const leadRow = (o: Row = {}) => ({ id: L1, org_id: ORG, retailer_id: R1, stage: "negotiation", score: null, temperature: null, owner_id: null, last_activity_at: "2026-11-02T00:00:00Z", ...o });
const mem = (role = "staff") => { h.tables.memberships = [{ user_id: "u1", org_id: ORG, role, organizations: { is_demo: false } }]; };

describe("B-2 persistence and API", () => {
  beforeEach(() => { vi.stubEnv("AUTH_MODE", "required"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test"); h.calls.length = 0; h.rpcCalls.length = 0; h.updateError = null; h.tables = { retailers: [retailerRow()], leads: [leadRow()], profiles: [], agent_activity: [] }; mem(); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const leadUpdates = () => h.calls.filter((c) => c.table === "leads" && c.op === "update");

  it("creating a retailer scores its lead from the saved details: only score and temperature are written, with the lead id and organisation, never the stage", async () => {
    const { liveCreateRetailer } = await import("@/services/live");
    h.rpcResult = { data: { created: true, retailer: retailerRow(), lead: leadRow({ stage: "new" }) }, error: null };
    h.tables.leads = [leadRow({ stage: "new" })];
    const out = await liveCreateRetailer({ business: "Aurelia", location: "Pune", category: "Boutique", contact: "Asha Rao", email: null, phone: null, instagram: "@aurelia", website: null, qualification: null });
    expect(leadUpdates()).toHaveLength(1);
    expect(leadUpdates()[0].eq).toMatchObject({ org_id: ORG, id: L1 });
    expect(leadUpdates()[0].payload).toEqual({ score: 100, temperature: "HOT" });
    expect(out).toMatchObject({ score: 100, temperature: "HOT", stage: "new" });
    expect(out.scoring).toMatchObject({ scored: true, computedScore: 100, earned: 80, maximum: 80 });
  });
  it("an incomplete retailer is scored low, not skipped: unknowns earn nothing", async () => {
    const { liveCreateRetailer } = await import("@/services/live");
    h.rpcResult = { data: { created: true, retailer: retailerRow({ category: null, location: null, contact: null, instagram: null }), lead: leadRow({ stage: "new" }) }, error: null };
    h.tables.leads = [leadRow({ stage: "new" })];
    const out = await liveCreateRetailer({ business: "Bare", location: null, category: null, contact: null, email: null, phone: null, instagram: null, website: null, qualification: null });
    expect(leadUpdates()[0].payload).toEqual({ score: 0, temperature: "COLD" });
    expect(out).toMatchObject({ score: 0, temperature: "COLD" });
  });
  it("editing a retailer recalculates; the stage, owner and activity date are untouched", async () => {
    const { liveUpdateRetailer } = await import("@/services/live");
    const out = await liveUpdateRetailer(R1, { business: "Aurelia", location: "Nashik", category: "Hardware", contact: "Asha Rao", email: null, phone: null, instagram: null, website: null, qualification: null });
    // the fake returns the stored retailer row for the update, so recompute from what it returns (Pune/Boutique/@aurelia/Asha) as the real database would return the new values
    expect(leadUpdates()).toHaveLength(1);
    expect(Object.keys(leadUpdates()[0].payload!).sort()).toEqual(["score", "temperature"]);
    expect(out!.stage).toBe("negotiation");
    expect(JSON.stringify(leadUpdates()[0].payload)).not.toMatch(/stage|last_activity|owner/);
  });
  it("nothing is written when the saved score is already right, so an unrelated edit causes no churn", async () => {
    const { liveUpdateRetailer } = await import("@/services/live");
    h.tables.leads = [leadRow({ score: 100, temperature: "HOT" })];
    await liveUpdateRetailer(R1, { business: "Aurelia", location: "Pune", category: "Boutique", contact: "Asha Rao", email: "new@x.com", phone: null, instagram: "@aurelia", website: null, qualification: "note" });
    expect(leadUpdates()).toHaveLength(0);
  });
  it("a failed score write never fails the retailer write: the lead keeps its old values", async () => {
    const { liveUpdateRetailer } = await import("@/services/live");
    h.updateError = { code: "XX000", message: "boom" };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const out = await liveUpdateRetailer(R1, { business: "Aurelia", location: "Pune", category: "Boutique", contact: "Asha Rao", email: null, phone: null, instagram: "@aurelia", website: null, qualification: null });
    expect(out).toMatchObject({ business: "Aurelia", stage: "negotiation", score: 0 });
  });
  it("a retailer with no lead is simply unscored (nothing to write)", async () => {
    const { liveUpdateRetailer } = await import("@/services/live");
    h.tables.leads = [];
    const out = await liveUpdateRetailer(R1, { business: "Aurelia", location: "Pune", category: "Boutique", contact: null, email: null, phone: null, instagram: null, website: null, qualification: null });
    expect(leadUpdates()).toHaveLength(0);
    expect(out!.scoring).toMatchObject({ scored: false });
  });
  it("another organisation's retailer is not found and scores nothing", async () => {
    const { liveUpdateRetailer } = await import("@/services/live");
    h.tables.retailers = [retailerRow({ org_id: "22222222-2222-4222-8222-222222222222" })];
    expect(await liveUpdateRetailer(R1, { business: "x", location: null, category: null, contact: null, email: null, phone: null, instagram: null, website: null, qualification: null })).toBeNull();
    expect(leadUpdates()).toHaveLength(0);
  });
  it("the retailer list and detail responses carry the saved score and temperature, and the explanation of how the current details score", async () => {
    const { liveRetailersAndDeals } = await import("@/services/live");
    h.tables.leads = [leadRow({ score: 63, temperature: "WARM" })];
    const { retailers, deals } = await liveRetailersAndDeals();
    expect(retailers[0]).toMatchObject({ score: 63, temperature: "WARM", stage: "negotiation" });
    expect(retailers[0].scoring).toMatchObject({ scored: true, computedScore: 100, maximum: 80 });
    expect(retailers[0].scoring!.factors.map((f) => f.label)).toEqual(["Category fit", "Location", "Instagram presence", "Named contact", "Recent engagement"]);
    expect(deals[0]).toMatchObject({ score: 63, stage: "negotiation" }); // the pipeline reads the saved value
  });
  it("the HTTP API returns the saved score and temperature (list, detail and the leads alias) and the factors, for the signed-in organisation only", async () => {
    h.tables.leads = [leadRow({ score: 81, temperature: "HOT" })];
    h.tables.retailers = [retailerRow(), retailerRow({ id: "aaaaaaaa-0000-4000-8000-000000000009", org_id: "22222222-2222-4222-8222-222222222222", business: "Other org" })];
    const hdr = { host: "app.test", origin: "https://app.test", "content-type": "application/json" };
    const list = await import("@/app/api/[resource]/route");
    const one = await import("@/app/api/[resource]/[id]/route");
    for (const resource of ["retailers", "leads"]) {
      const rows = await (await list.GET(new Request(`https://app.test/api/${resource}`, { headers: hdr }), { params: Promise.resolve({ resource }) })).json();
      expect(rows).toHaveLength(1); // the other organisation's retailer is not returned
      expect(rows[0]).toMatchObject({ business: "Aurelia", score: 81, temperature: "HOT", stage: "negotiation" });
      expect(rows[0].scoring.factors).toHaveLength(5);
    }
    const detail = await (await one.GET(new Request(`https://app.test/api/retailers/${R1}`, { headers: hdr }), { params: Promise.resolve({ resource: "retailers", id: R1 }) })).json();
    expect(detail).toMatchObject({ score: 81, temperature: "HOT", scoring: { scored: true, maximum: 80 } });
  });
  it("an unscored lead (saved before B-2) is reported as not scored; its temperature is not presented as a computed result", async () => {
    const { liveRetailersAndDeals } = await import("@/services/live");
    const { retailers } = await liveRetailersAndDeals();
    expect(retailers[0].scoring!.scored).toBe(false);
  });
  it("the orchestrator's live brief counts HOT leads from the SAVED temperature (no new scope: it already reads retailers)", async () => {
    const { liveRetailersAndDeals } = await import("@/services/live");
    h.tables.retailers = [retailerRow(), retailerRow({ id: "aaaaaaaa-0000-4000-8000-000000000002", business: "Second" })];
    h.tables.leads = [leadRow({ score: 90, temperature: "HOT" }), leadRow({ id: "bbbbbbbb-0000-4000-8000-000000000002", retailer_id: "aaaaaaaa-0000-4000-8000-000000000002", score: 40, temperature: "COLD" })];
    const { retailers } = await liveRetailersAndDeals();
    expect(retailers.filter((r) => r.temperature === "HOT").map((r) => r.business)).toEqual(["Aurelia"]);
  });
});

/* ---------- consistency with the database's own rule (B-1 trigger) ---------- */
describe("B-2 scores are always accepted by the database's score/temperature rule", () => {
  const stub = `create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create schema auth;
    create table auth.users (id uuid primary key, raw_user_meta_data jsonb);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.sub', true), '')::uuid $$;
    grant usage on schema auth to anon, authenticated, service_role; grant execute on function auth.uid() to anon, authenticated, service_role;
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;`;
  it("every score the rule can produce, written together with its temperature, passes the trigger; and a stage move is independent of the score", async () => {
    const db = new PGlite();
    await db.exec(stub);
    for (const f of ["20261101000000_foundation", "20261115000000_b2b_lead_integrity"]) await db.exec(readFileSync(`supabase/migrations/${f}.sql`, "utf8"));
    const U = "11111111-0000-0000-0000-000000000001", O = "aaaaaaaa-0000-0000-0000-000000000001";
    await db.exec(`insert into auth.users (id) values ('${U}'); insert into public.organizations (id, name) values ('${O}', 'A'); insert into public.memberships (org_id, user_id, role) values ('${O}', '${U}', 'staff');
      insert into public.retailers (id, org_id, business) values ('cccccccc-0000-0000-0000-000000000001', '${O}', 'R');
      insert into public.leads (id, org_id, retailer_id) values ('dddddddd-0000-0000-0000-000000000001', '${O}', 'cccccccc-0000-0000-0000-000000000001');`);
    await db.exec(`select set_config('request.jwt.sub', '${U}', false); set role authenticated;`);
    const seen = new Set<string>();
    for (let m = 0; m < 16; m++) {
      const s = scoreRetailer({ category: m & 1 ? "Gift boutique" : "Hardware", location: m & 2 ? "Delhi" : "Nashik", instagram: m & 4 ? "@x" : null, contact: m & 8 ? "Ravi" : "To be confirmed" });
      await db.query(`update public.leads set score = ${s.score}, temperature = '${s.temperature}' where id = 'dddddddd-0000-0000-0000-000000000001'`);
      seen.add(s.temperature);
    }
    expect([...seen].sort()).toEqual(["COLD", "HOT", "WARM"]); // all three bands are reachable
    // scoring is independent of the stage: the stage is where a person left it, and a person moves it
    const row = (await db.query<{ stage: string; score: number }>("select stage, score from public.leads")).rows[0];
    expect(row.stage).toBe("new");
    await db.query("update public.leads set stage = 'qualified' where id = 'dddddddd-0000-0000-0000-000000000001'");
    expect((await db.query<{ score: number }>("select score from public.leads")).rows[0].score).toBe(row.score);
    await db.close();
  }, 60000);
});
