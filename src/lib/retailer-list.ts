/** Retailers screen: search, stage filter and paging over rows already loaded for this organisation. Pure: no database, no network. The API and the data read are
 *  unchanged; this only decides which of the already-allowed rows the page shows. Same behaviour as the customers screen (src/lib/customer-list.ts). */
import type { PipelineStage, Retailer } from "@/types";

export const RETAILER_PAGE_SIZE = 25;
export const STAGE_FILTERS = ["all", "open", "new", "qualified", "contacted", "interested", "negotiation", "won", "lost"] as const;
export type StageFilter = (typeof STAGE_FILTERS)[number];
const isStageFilter = (v: unknown): v is StageFilter => typeof v === "string" && (STAGE_FILTERS as readonly string[]).includes(v);

/** The app's placeholder for a missing detail is never searched as if it were data. */
const real = (s: string) => (s.trim().toLowerCase() === "not recorded" ? "" : s);

/** Case-insensitive match on business, location, category, contact, email, Instagram handle (with or without @), website, or the digits of a phone number. */
export function searchRetailers(rows: Retailer[], query: string): Retailer[] {
  const q = query.trim().toLowerCase().replace(/^@/, "");
  if (!q) return rows;
  const digits = q.replace(/\D/g, "");
  return rows.filter((r) =>
    [r.business, r.location, r.category, r.contact, r.email, r.instagram.replace(/^@/, ""), r.website].map(real).some((v) => v.toLowerCase().includes(q))
    || (digits.length >= 3 && real(r.phone).replace(/\D/g, "").includes(digits)));
}

/** "open" = still in play (not won or lost); a stage name = exactly that stage; anything else = all. */
export function filterByStage(rows: Retailer[], stage: StageFilter): Retailer[] {
  if (stage === "all") return rows;
  if (stage === "open") return rows.filter((r) => r.stage !== "won" && r.stage !== "lost");
  return rows.filter((r) => r.stage === (stage as PipelineStage));
}

export interface RetailerView { rows: Retailer[]; total: number; page: number; pages: number; query: string; stage: StageFilter }

/** `page` is 1-based; a missing, malformed or out-of-range value falls back to the nearest valid page, and an unknown stage filter to "all". */
export function viewRetailers(all: Retailer[], rawQuery: string | undefined, rawStage: string | undefined, rawPage: string | undefined, size = RETAILER_PAGE_SIZE): RetailerView {
  const query = (rawQuery ?? "").slice(0, 100).trim();
  const stage: StageFilter = isStageFilter(rawStage) ? rawStage : "all";
  const found = filterByStage(searchRetailers(all, query), stage);
  const pages = Math.max(1, Math.ceil(found.length / size));
  const n = Number.parseInt(rawPage ?? "1", 10);
  const page = Number.isFinite(n) ? Math.min(Math.max(n, 1), pages) : 1;
  return { rows: found.slice((page - 1) * size, page * size), total: found.length, page, pages, query, stage };
}
