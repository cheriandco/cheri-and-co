/** The prospect review service: what it sends to the database function, and how it behaves when the migration is not applied. The database client is faked. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ live: true, rpc: [] as { fn: string; args: Record<string, unknown> }[], rpcError: null as null | { code?: string; message: string }, select: { data: [] as unknown[], error: null as null | { code?: string; message: string } } }));
vi.mock("@/lib/auth/access", async (o) => ({ ...(await o<typeof import("@/lib/auth/access")>()), isLiveOrg: async () => h.live }));
vi.mock("@/services/live", () => {
  const chain = { eq: () => chain, in: async () => h.select };
  return {
    ctx: async () => ({ orgId: "org-1", userId: "u1", supabase: { from: () => ({ select: () => chain }), rpc: async (fn: string, args: Record<string, unknown>) => { h.rpc.push({ fn, args }); return { data: null, error: h.rpcError }; } } }),
    fail: (e: { message: string }) => { throw new Error(`fail: ${e.message}`); },
  };
});
import { priorReviews, recordReview } from "@/services/prospect-reviews";

beforeEach(() => { h.live = true; h.rpc = []; h.rpcError = null; h.select = { data: [], error: null }; });

describe("recordReview", () => {
  it("sends the decision to record_prospect_review for this organisation, with a reason only for a rejection", async () => {
    expect(await recordReview({ placeRef: "LOCALTEST_2", decision: "rejected", reason: "wrong_category", note: " Clothing only " })).toEqual({ ok: true });
    expect(h.rpc[0]).toEqual({ fn: "record_prospect_review", args: { p_org_id: "org-1", p_provider: "local_test", p_place_ref: "LOCALTEST_2", p_decision: "rejected", p_reason: "wrong_category", p_note: "Clothing only", p_retailer_id: null } });
    await recordReview({ placeRef: "LOCALTEST_3", decision: "deferred", reason: "other" });
    expect(h.rpc[1].args).toMatchObject({ p_reason: null });
  });
  it("refuses a rejection without a valid reason before calling the database", async () => {
    expect(await recordReview({ placeRef: "X", decision: "rejected" })).toMatchObject({ ok: false, status: 400 });
    expect(await recordReview({ placeRef: "X", decision: "rejected", reason: "because" })).toMatchObject({ ok: false, status: 400 });
    expect(h.rpc).toEqual([]);
  });
  it("only an accepted decision carries a retailer", async () => {
    await recordReview({ placeRef: "A", decision: "accepted", retailerId: "r1" });
    await recordReview({ placeRef: "B", decision: "deferred", retailerId: "r1" });
    expect(h.rpc.map((c) => c.args.p_retailer_id)).toEqual(["r1", null]);
  });
  it("reports 'not set up' (503) when the function does not exist, and null for a demo organisation", async () => {
    h.rpcError = { code: "PGRST202", message: "Could not find the function public.record_prospect_review" };
    expect(await recordReview({ placeRef: "A", decision: "deferred" })).toMatchObject({ ok: false, status: 503 });
    h.live = false;
    expect(await recordReview({ placeRef: "A", decision: "deferred" })).toBeNull();
  });
});

describe("priorReviews", () => {
  it("maps rows by place reference", async () => {
    h.select.data = [{ place_ref: "L1", decision: "rejected", reason: "not_a_fit", note: null, reviewed_at: "2026-12-03T00:00:00Z", review_count: 2 }];
    const r = await priorReviews(["L1", "L2"]);
    expect(r.available).toBe(true);
    expect(r.byRef.get("L1")).toMatchObject({ decision: "rejected", reason: "not_a_fit", reviewCount: 2 });
    expect(r.byRef.has("L2")).toBe(false);
  });
  it("is unavailable, not an error, when the table does not exist", async () => {
    h.select.error = { code: "42P01", message: 'relation "prospect_reviews" does not exist' };
    expect(await priorReviews(["L1"])).toMatchObject({ available: false });
  });
});
