/** Remembers which discovery candidates a person already reviewed (migration 20261124, local only). Stores only the candidate reference and the decision, never
 *  provider content. If the migration is not applied the history is simply unavailable: discovery keeps working and says so. */
import { isLiveOrg } from "@/lib/auth/access";
import { isRejectReason, type PriorReview, type RejectReason, type ReviewDecision } from "@/lib/prospect-review";
import { ctx, fail } from "./live";

const PROVIDER = "local_test";
const missing = (e: { code?: string; message: string }) => e.code === "42P01" || e.code === "42883" || e.code === "PGRST205" || e.code === "PGRST202" || /relation .* does not exist|schema cache|Could not find the (table|function)/i.test(e.message);

interface Row { place_ref: string; decision: ReviewDecision; reason: RejectReason | null; note: string | null; reviewed_at: string; review_count: number }

/** Earlier decisions for these candidates. available=false when the table does not exist yet. */
export async function priorReviews(placeRefs: readonly string[]): Promise<{ available: boolean; byRef: Map<string, PriorReview> }> {
  const byRef = new Map<string, PriorReview>();
  if (!placeRefs.length || !(await isLiveOrg())) return { available: true, byRef };
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("prospect_reviews").select("place_ref, decision, reason, note, reviewed_at, review_count").eq("org_id", orgId).eq("provider", PROVIDER).in("place_ref", [...placeRefs]);
  if (error) { if (missing(error)) return { available: false, byRef }; fail(error); }
  for (const r of (data ?? []) as Row[]) byRef.set(r.place_ref, { decision: r.decision, reason: r.reason, note: r.note, reviewedAt: r.reviewed_at, reviewCount: r.review_count });
  return { available: true, byRef };
}

export type RecordResult = { ok: true } | { ok: false; status: 400 | 409 | 503; error: string };

/** Records a decision. A rejection needs a reason; the database enforces it too. Never throws for "not set up". */
export async function recordReview(input: { placeRef: string; decision: ReviewDecision; reason?: string | null; note?: string | null; retailerId?: string | null }): Promise<RecordResult | null> {
  if (!(await isLiveOrg())) return null;
  if (input.decision === "rejected" && !isRejectReason(input.reason)) return { ok: false, status: 400, error: "Choose a reason for rejecting this candidate." };
  const { supabase, orgId } = await ctx();
  const { error } = await supabase.rpc("record_prospect_review", {
    p_org_id: orgId, p_provider: PROVIDER, p_place_ref: input.placeRef, p_decision: input.decision,
    p_reason: input.decision === "rejected" ? input.reason : null, p_note: input.note?.trim().slice(0, 300) || null, p_retailer_id: input.decision === "accepted" ? input.retailerId ?? null : null,
  });
  if (error) {
    if (missing(error)) return { ok: false, status: 503, error: "Review history is not set up yet. The database migration has not been applied." };
    if (error.code === "P0001" || error.code === "23514") return { ok: false, status: 400, error: "That decision could not be recorded." };
    fail(error);
  }
  return { ok: true };
}
