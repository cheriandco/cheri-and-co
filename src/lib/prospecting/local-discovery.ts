/** LOCAL TEST discovery. No network, no Google: invented, clearly labelled places in the Places-shaped transient type, so the discovery →
 *  qualification → scoring path can be exercised end to end without credentials. The real provider needs GOOGLE_PLACES_ENABLED and a key,
 *  which are client decisions (docs/GOOGLE_MAPS_B2B_PHASE1_SCHEMA_PROPOSAL.md). Refused in production.
 *
 *  Nothing from a search result is written to the CRM. A person accepts a candidate by entering contact details from an independent
 *  source (humanEnteredContact); that is the only thing the CRM receives. */
import { evaluateCandidate, type CampaignLocation, type Evaluation, type KnownBusiness } from "./scoring";
import { sealTransient, type GoogleTransient } from "./transient";

export const LOCAL_TEST_LABEL = "Local test data. Not from Google. Invented shops for testing only.";

export class LocalDiscoveryRefused extends Error {
  constructor() { super("Local test discovery is not available in production."); this.name = "LocalDiscoveryRefused"; }
}
/** The caller passes the environment: this module never reads it (only places/config.ts may). */
export function assertLocalDiscoveryAllowed(env: Record<string, string | undefined>): void {
  if (env.NODE_ENV === "production") throw new LocalDiscoveryRefused();
}

const T = "2026-01-01T00:00:00.000Z";
const mk = (id: string, name: string, city: string, state: string, pin: string, type: string, extra: Partial<Parameters<typeof sealTransient>[0]> = {}) =>
  sealTransient({ placeId: `LOCALTEST_${id}`, displayName: `TEST · ${name}`, formattedAddress: `Test Lane, ${city}, ${state} ${pin}`,
    addressComponents: [{ longText: city, shortText: city, types: ["locality"] }, { longText: state, shortText: state, types: ["administrative_area_level_1"] }, { longText: pin, shortText: pin, types: ["postal_code"] }],
    types: [type, "store"], primaryType: type, businessStatus: "OPERATIONAL", fetchedAt: T, ...extra });

const site = (slug: string) => `https://${slug}.test.invalid`;
export const LOCAL_TEST_PLACES: readonly GoogleTransient[] = [
  mk("1", "Aarav Jewels", "Indore", "Madhya Pradesh", "452001", "jewelry_store", { rating: 4.4, userRatingCount: 120, websiteUri: site("aarav") }),
  mk("2", "Bhopal Boutique", "Bhopal", "Madhya Pradesh", "462001", "clothing_store"),
  mk("3", "Closed Gifts", "Indore", "Madhya Pradesh", "452002", "gift_shop", { businessStatus: "CLOSED_PERMANENTLY" }),
  mk("4", "Chennai Gold House", "Chennai", "Tamil Nadu", "600001", "jewelry_store"),
  mk("5", "Indore Accessories Hub", "Indore", "Madhya Pradesh", "452010", "store"),
  mk("6", "Nira Imitation Jewellery", "Bhopal", "Madhya Pradesh", "462003", "jewelry_store", { rating: 4.1, userRatingCount: 64 }),
  mk("7", "Glow Cosmetics Corner", "Indore", "Madhya Pradesh", "452003", "cosmetics_store", { rating: 4.6, userRatingCount: 210, websiteUri: site("glow") }),
  mk("8", "Bhopal Beauty Supply", "Bhopal", "Madhya Pradesh", "462011", "cosmetics_store"),
  mk("9", "Giftsy Gift Shop", "Bhopal", "Madhya Pradesh", "462016", "gift_shop", { rating: 4.3, userRatingCount: 38 }),
  mk("10", "Indore Novelty Bazaar", "Indore", "Madhya Pradesh", "452007", "store", { rating: 3.9, userRatingCount: 22 }),
  mk("11", "Ladies Accessories Point", "Indore", "Madhya Pradesh", "452001", "clothing_store", { rating: 4.2, userRatingCount: 51 }),
  mk("12", "Sharma Kirana General Store", "Bhopal", "Madhya Pradesh", "462001", "grocery_store"),
  mk("13", "Rahul General Stores", "Indore", "Madhya Pradesh", "452004", "convenience_store"),
];

/** The agreed first search: Bhopal and Indore (Madhya Pradesh), the target retail categories. */
export const DEFAULT_LOCATIONS: readonly CampaignLocation[] = [
  { city: "Bhopal", state: "Madhya Pradesh", kind: "target" },
  { city: "Indore", state: "Madhya Pradesh", kind: "target" },
];
export const TARGET_CITIES = ["Bhopal", "Indore"] as const;

/** Category searches the client asked for. `types` are Places types the match uses; `nameHint` narrows a shared type by the shop's name. */
export interface SearchPreset { id: string; label: string; types: readonly string[]; nameHint?: RegExp }
export const SEARCH_PRESETS: readonly SearchPreset[] = [
  { id: "jewellery", label: "Jewellery stores", types: ["jewelry_store"] },
  { id: "imitation", label: "Imitation jewellery stores", types: ["jewelry_store"], nameHint: /imitation|artificial|fashion/i },
  { id: "cosmetics", label: "Cosmetics and beauty supply stores", types: ["cosmetics_store", "beauty_supply_store"] },
  { id: "gift", label: "Gift shops", types: ["gift_shop"] },
  { id: "novelty", label: "Novelty stores", types: ["store"], nameHint: /novelty/i },
  { id: "accessories", label: "Ladies' accessories stores", types: ["clothing_store", "store"], nameHint: /accessor|ladies|boutique/i },
];

/** Kirana, grocery and general stores are not targets. Decided by place type or by the shop's name. */
const EXCLUDED_TYPES = ["grocery_store", "supermarket", "convenience_store"];
export function exclusionReason(p: GoogleTransient): string | null {
  const types = new Set([p.primaryType, ...p.types]);
  if (EXCLUDED_TYPES.some((t) => types.has(t)) || /kirana|general store|provision/i.test(p.displayName ?? "")) return "Kirana and general stores are not a target";
  return null;
}

export interface DiscoveryFilter { category?: string; preset?: string; city?: string; pin?: string }

/** Filters by category (matches the place types), city and 6-digit PIN. An invalid PIN is an error, never "match everything". */
export function filterLocal(f: DiscoveryFilter, places: readonly GoogleTransient[] = LOCAL_TEST_PLACES): GoogleTransient[] {
  const pin = f.pin?.trim();
  if (pin && !/^\d{6}$/.test(pin)) throw new RangeError("A PIN code has six digits.");
  const city = f.city?.trim().toLowerCase();
  const cat = f.category?.trim().toLowerCase();
  const preset = f.preset ? SEARCH_PRESETS.find((x) => x.id === f.preset) : undefined;
  if (f.preset && !preset) throw new RangeError("Unknown category.");
  return places.filter((p) =>
    (!city || (p.addressComponents ?? []).some((c) => c.types.includes("locality") && c.longText?.toLowerCase() === city)) &&
    (!pin || (p.addressComponents ?? []).some((c) => c.types.includes("postal_code") && c.longText === pin)) &&
    (!cat || p.types.some((t) => t.toLowerCase().includes(cat))) &&
    (!preset || (preset.types.some((t) => p.types.includes(t)) && (!preset.nameHint || preset.nameHint.test(p.displayName ?? "")))));
}

export interface TriagedCandidate { placeId: string; name: string; evaluation: Evaluation }

/** Scores every candidate with the real rubric and outcome rules, against the organisation's existing retailers (duplicates). Persists nothing. */
export function triage(places: readonly GoogleTransient[], locations: readonly CampaignLocation[], known: readonly KnownBusiness[] = [], env: Record<string, string | undefined> = {}): TriagedCandidate[] {
  assertLocalDiscoveryAllowed(env);
  return places.map((place) => ({ placeId: place.placeId, name: place.displayName ?? "", evaluation: evaluateCandidate({ place, locations, known }) }));
}

/* ---------- what the Discovery screen shows ---------- */

const CRITERION_LABEL: Record<string, string> = { category: "Category fit", assortment: "Assortment", businessModel: "Business model", geography: "Location", activity: "Activity", contactability: "Contactability" };
const FLAG_TEXT: Record<string, string> = {
  POSSIBLE_PRECIOUS_METAL_JEWELLER: "May be a precious-metal jeweller", POSSIBLE_MANUFACTURER_OR_WHOLESALER: "May be a manufacturer or wholesaler", REPAIR_ONLY_WORDING: "Repair-only wording",
  ONLINE_ONLY_INDICATION: "May be online only", TEMPORARILY_CLOSED: "Temporarily closed", CATEGORY_INFERENCE_ONLY: "Category inferred, not confirmed", ASSORTMENT_NOT_VERIFIED: "Assortment not verified by a person",
};

export interface CandidateView {
  placeId: string; name: string; category: string; address: string;
  phone: string | null; website: string | null; rating: number | null; ratingCount: number | null;
  score: number; band: "high" | "medium" | "low";
  /** Plain reasons, one per scored criterion, then review flags. */
  reasons: string[];
  outcome: Evaluation["outcome"]["status"];
  rejectedBecause: string | null;
  duplicateOf: { id: string; rule: string; undoable: boolean } | null;
  excluded: string | null;
  /** A person may only accept a candidate that is not rejected, excluded or a duplicate. */
  acceptable: boolean;
}

const REJECT_TEXT = { HARD_PERMANENTLY_CLOSED: "Permanently closed", HARD_OUTSIDE_LOCATIONS: "Outside the campaign locations" } as const;

export function viewCandidate(place: GoogleTransient, evaluation: Evaluation): CandidateView {
  const o = evaluation.outcome, sc = evaluation.score;
  const excluded = exclusionReason(place);
  const reasons = (Object.entries(sc.criteria) as [string, { points: number; max: number }][]).map(([k, c]) => `${CRITERION_LABEL[k] ?? k}: ${c.points} of ${c.max}`);
  for (const f of sc.flags) reasons.push(FLAG_TEXT[f] ?? f);
  if (sc.unknowns.length) reasons.push(`Not known (scored 0): ${sc.unknowns.map((u) => CRITERION_LABEL[u] ?? u).join(", ")}`);
  const rejectedBecause = o.status === "rejected" ? REJECT_TEXT[o.rule] : null;
  const duplicateOf = o.status === "duplicate" ? { id: o.matchedId, rule: o.rule, undoable: o.undoable } : null;
  return {
    placeId: place.placeId, name: place.displayName ?? "", category: place.primaryType ?? place.types[0] ?? "", address: place.formattedAddress ?? "",
    phone: place.nationalPhoneNumber ?? null, website: place.websiteUri ?? null, rating: place.rating ?? null, ratingCount: place.userRatingCount ?? null,
    score: sc.total, band: sc.band, reasons, outcome: o.status, rejectedBecause, duplicateOf, excluded,
    acceptable: !excluded && !rejectedBecause && !duplicateOf,
  };
}
