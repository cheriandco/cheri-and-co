/** Prospect review decisions: the plain vocabulary shared by the service, the route and the Discovery screen. Nothing here reads a database. */
export const REVIEW_DECISIONS = ["accepted", "rejected", "deferred"] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export const REJECT_REASONS = ["not_a_fit", "wrong_category", "wrong_location", "closed_or_gone", "already_known", "other"] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];
export const REJECT_REASON_LABELS: Record<RejectReason, string> = {
  not_a_fit: "Not a fit for Cheri & Co.", wrong_category: "Wrong kind of shop", wrong_location: "Wrong location", closed_or_gone: "Closed or gone", already_known: "Already known to us", other: "Other reason",
};
export const isRejectReason = (v: unknown): v is RejectReason => typeof v === "string" && (REJECT_REASONS as readonly string[]).includes(v);

/** What the Discovery screen knows about an earlier decision. */
export interface PriorReview { decision: ReviewDecision; reason: RejectReason | null; note: string | null; reviewedAt: string; reviewCount: number }
