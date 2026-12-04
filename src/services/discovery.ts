/** B2B discovery for a live organisation, using the LOCAL TEST provider (src/lib/prospecting/local-discovery.ts). No network, no Google.
 *  Search results are never written anywhere. A person accepts a candidate by typing contact details from an independent source; only that
 *  (plus the provider's place id and the score) reaches the CRM. */
import { AuthError, ConflictError, isLiveOrg } from "@/lib/auth/access";
import { getAuthUser } from "@/lib/auth/session";
import { HumanContactError, humanEnteredContact } from "@/lib/prospecting/human";
import {
  DEFAULT_LOCATIONS, LOCAL_TEST_LABEL, LOCAL_TEST_PLACES, filterLocal, triage, viewCandidate, assertLocalDiscoveryAllowed, type CandidateView, type DiscoveryFilter,
} from "@/lib/prospecting/local-discovery";
import { websiteDomain, type KnownBusiness } from "@/lib/prospecting/scoring";
import { normalisePhone } from "@/lib/whatsapp-link";
import type { Retailer } from "@/types";
import type { PriorReview } from "@/lib/prospect-review";
import { createRetailer, getRetailers } from "./index";
import { priorReviews, recordReview } from "./prospect-reviews";

const PLACE_TAG = /\[place (LOCALTEST_\d+)\]/;

export function knownFromRetailers(rs: readonly Retailer[]): KnownBusiness[] {
  return rs.map((r) => ({
    id: r.id, source: "crm" as const, name: r.business, locality: r.location.split(",")[0],
    placeId: PLACE_TAG.exec(r.qualification ?? "")?.[1], phone: r.phone, website: r.website,
  }));
}

export type ReviewedCandidate = CandidateView & { review: PriorReview | null };
export interface DiscoveryResult {
  provider: "local_test"; label: string; live: false; candidates: ReviewedCandidate[];
  /** Rejected candidates left out of the list (shown again with includeRejected). */
  hiddenRejected: number;
  /** false when the review history tables are not set up (nothing is hidden or remembered then). */
  historyAvailable: boolean;
}

/** null when the organisation is not live (the demo has its own sample panel). Throws RangeError for a bad PIN or unknown category. */
export async function searchDiscovery(filter: DiscoveryFilter, opts: { includeRejected?: boolean } = {}): Promise<DiscoveryResult | null> {
  if (!(await isLiveOrg())) return null;
  assertLocalDiscoveryAllowed({ NODE_ENV: process.env.NODE_ENV });
  const places = filterLocal(filter);
  const known = knownFromRetailers(await getRetailers());
  const views = triage(places, DEFAULT_LOCATIONS, known, { NODE_ENV: process.env.NODE_ENV }).map((t, i) => viewCandidate(places[i], t.evaluation));
  const history = await priorReviews(places.map((p) => p.placeId));
  const all: ReviewedCandidate[] = views.map((v) => ({ ...v, review: history.byRef.get(v.placeId) ?? null }));
  const shown = opts.includeRejected ? all : all.filter((c) => c.review?.decision !== "rejected");
  // a rejected candidate can still be re-considered: it stays acceptable only if the rules allow it, and a new decision replaces the old one (the history keeps both)
  return {
    provider: "local_test", label: LOCAL_TEST_LABEL, live: false, historyAvailable: history.available, hiddenRejected: all.length - shown.length,
    candidates: shown.sort((a, b) => Number(b.acceptable) - Number(a.acceptable) || b.score - a.score),
  };
}

/** A person rejects (with a reason) or sets aside ("not now") a candidate. null when not live; 404 for an unknown candidate. */
export async function reviewCandidate(input: { placeId: string; decision: "rejected" | "deferred"; reason?: string | null; note?: string | null }) {
  if (!(await isLiveOrg())) return null;
  assertLocalDiscoveryAllowed({ NODE_ENV: process.env.NODE_ENV });
  if (!LOCAL_TEST_PLACES.some((p) => p.placeId === input.placeId)) return { ok: false as const, status: 404 as const, error: "Candidate not found." };
  return recordReview({ placeRef: input.placeId, decision: input.decision, reason: input.reason, note: input.note });
}

export interface AcceptInput {
  placeId: string; businessName: string; phone?: string; email?: string; website?: string; address?: string; category?: string;
  sourceType: string; sourceReference: string; attested: boolean;
}

export type AcceptResult = { ok: true; retailer: Retailer } | { ok: false; status: 400 | 404 | 409; error: string };

export async function acceptCandidate(input: AcceptInput): Promise<AcceptResult | null> {
  if (!(await isLiveOrg())) return null;
  assertLocalDiscoveryAllowed({ NODE_ENV: process.env.NODE_ENV });
  const user = await getAuthUser();
  if (!user) throw new AuthError(401, "Sign in required.");
  const place = LOCAL_TEST_PLACES.find((p) => p.placeId === input.placeId);
  if (!place) return { ok: false, status: 404, error: "Candidate not found." };
  let contact;
  try {
    contact = humanEnteredContact({ ...input, attestedBy: user.name || user.email || "Signed-in user" });
  } catch (e) {
    if (e instanceof HumanContactError) return { ok: false, status: 400, error: e.message };
    throw e;
  }
  const res = await searchDiscovery({});
  const view = res?.candidates.find((c) => c.placeId === input.placeId);
  if (!view) return { ok: false, status: 404, error: "Candidate not found." };
  if (view.excluded) return { ok: false, status: 409, error: view.excluded + "." };
  if (view.rejectedBecause) return { ok: false, status: 409, error: `Rejected: ${view.rejectedBecause.toLowerCase()}.` };
  const known = knownFromRetailers(await getRetailers());
  if (view.duplicateOf) return { ok: false, status: 409, error: "This business looks like one already in your leads. Merging duplicates needs the owner's decision and is not available here." };
  const typedPhone = normalisePhone(contact.phone), typedSite = websiteDomain(contact.website);
  const typedDup = known.find((k) => (typedSite && websiteDomain(k.website) === typedSite) || (typedPhone && normalisePhone(k.phone) === typedPhone));
  if (typedDup) return { ok: false, status: 409, error: "A lead with this phone number or website already exists." };
  const note = `Accepted from discovery [place ${place.placeId}]. Fit ${view.score}/100 (${view.band}). Contact source: ${contact.sourceType.replace(/_/g, " ")} (${contact.sourceReference}); attested by ${contact.attestedBy}. ${LOCAL_TEST_LABEL}`;
  const retailer = await createRetailer({
    business: contact.businessName, location: contact.address ?? null, category: input.category?.trim() || null, contact: null, email: contact.email ?? null,
    phone: contact.phone ?? null, instagram: null, website: contact.website ?? null, qualification: note,
  }, { source: "other" });
  if (!retailer) throw new ConflictError("The lead could not be saved.");
  // remember the decision (best effort: a missing history table must not undo a saved lead)
  try { await recordReview({ placeRef: place.placeId, decision: "accepted", retailerId: retailer.id }); } catch { /* the lead is saved; the history is an extra */ }
  return { ok: true, retailer };
}
