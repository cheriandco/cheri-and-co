/** A-1: read-time matching of a catalogue product to an Amazon listing by SKU. Pure. Nothing is stored, nothing is written to either record.
 *
 *  Rules (also in docs/AMAZON_INTELLIGENCE_A1.md):
 *  - The key is the SKU with leading and trailing whitespace removed. Nothing else is changed: Amazon seller SKUs are case-sensitive, so "ring-1" and "RING-1" are
 *    different SKUs and are NOT linked (a case-insensitive match could attach the wrong listing). Inner characters, zeros and punctuation are never touched.
 *  - A blank product SKU is "sku_unavailable". A blank listing SKU can never be linked to anything.
 *  - A link is made only when exactly one product and exactly one listing share the key. Two listings with one key, or two products with one key, are "ambiguous" for
 *    every product involved: the product is never silently attached to one of several candidates.
 *  - The original SKU strings are kept on the result for display. */
import type { ProductRow } from "./repo";

export interface ListingLink {
  sellerSku: string; asin: string | null; title: string | null; listingStatus: string[];
  issueErrorCount: number; issueWarningCount: number; price: number | null; currencyCode: string | null;
}

export type SkuMatch =
  | { status: "linked"; listing: ListingLink }
  | { status: "unlinked" }
  | { status: "sku_unavailable" }
  | { status: "ambiguous"; candidates: number };

export const SKU_MATCH_LABEL: Record<SkuMatch["status"], string> = {
  linked: "Linked", unlinked: "Unlinked", sku_unavailable: "SKU unavailable", ambiguous: "Ambiguous match",
};

/** The one place a SKU is normalised: trim only. Null for a missing or blank SKU. */
export function skuKey(sku: string | null | undefined): string | null {
  if (typeof sku !== "string") return null;
  const k = sku.trim();
  return k === "" ? null : k;
}

const toLink = (p: ProductRow): ListingLink => ({
  sellerSku: p.sellerSku, asin: p.asin, title: p.title, listingStatus: p.listingStatus,
  issueErrorCount: p.issueErrorCount, issueWarningCount: p.issueWarningCount, price: p.price, currencyCode: p.currencyCode,
});

/** `products` are the catalogue rows (id and sku only are read); `listings` are the Amazon listings of ONE organisation, environment and marketplace. */
export function matchProductsToListings(products: { id: string; sku: string | null | undefined }[], listings: ProductRow[]): Map<string, SkuMatch> {
  const byKey = new Map<string, ProductRow[]>();
  for (const l of listings) {
    const k = skuKey(l.sellerSku);
    if (k) byKey.set(k, [...(byKey.get(k) ?? []), l]);
  }
  const productsPerKey = new Map<string, number>();
  for (const p of products) { const k = skuKey(p.sku); if (k) productsPerKey.set(k, (productsPerKey.get(k) ?? 0) + 1); }

  const out = new Map<string, SkuMatch>();
  for (const p of products) {
    const k = skuKey(p.sku);
    if (!k) { out.set(p.id, { status: "sku_unavailable" }); continue; }
    const found = byKey.get(k) ?? [];
    if (!found.length) out.set(p.id, { status: "unlinked" });
    else if (found.length > 1 || (productsPerKey.get(k) ?? 0) > 1) out.set(p.id, { status: "ambiguous", candidates: Math.max(found.length, productsPerKey.get(k) ?? 0) });
    else out.set(p.id, { status: "linked", listing: toLink(found[0]) });
  }
  return out;
}
