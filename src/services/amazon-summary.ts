/** A-1: read-only Amazon data for the dashboard, the Orchestrator and the product pages (live organisations only).
 *  Runs as the signed-in user's own Supabase session, so RLS applies; no service-role key. Every query is scoped to the organisation from the verified session and
 *  to the one Amazon environment and marketplace named by server configuration. It never writes, never calls Amazon, and never throws to its caller: a failure
 *  becomes a state the page can show, so a broken Amazon read cannot take the dashboard down. */
import { cache } from "react";
import { isLiveOrg } from "@/lib/auth/access";
import { getAuthUser } from "@/lib/auth/session";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { amazonConfigStatus, describeConfigProblem } from "@/lib/amazon/config";
import { SupabaseAmazonRepo, isMissingTable, AmazonStoreError } from "@/lib/amazon/supabase-repo";
import { summarizeInsights, type AmazonSummary } from "@/lib/amazon/summary";
import { matchProductsToListings, type SkuMatch } from "@/lib/amazon/sku-match";

type Opened =
  | { ok: true; repo: SupabaseAmazonRepo; environment: "sandbox" | "production" }
  | { ok: false; summary: Exclude<AmazonSummary, { state: "empty" | "ready" }> };

const tablesMissing = (e: unknown) => e instanceof AmazonStoreError ? /not installed/.test(e.message) : e instanceof Error && isMissingTable({ message: e.message });

async function open(): Promise<Opened> {
  const status = amazonConfigStatus();
  if (!status.ok) return { ok: false, summary: { state: "not_configured", message: describeConfigProblem(status) } };
  const user = await getAuthUser();
  const supabase = await createSupabaseServerClient();
  if (!user?.orgId || !supabase) return { ok: false, summary: { state: "unavailable" } };
  return { ok: true, repo: new SupabaseAmazonRepo(supabase, user.orgId, status.config.environment, status.config.marketplaceId), environment: status.config.environment };
}

/** null for a demo organisation: it never reads Amazon tables and keeps its sample dashboard. */
async function summaryOnce(): Promise<AmazonSummary | null> {
  if (!(await isLiveOrg())) return null;
  let environment: "sandbox" | "production" = "sandbox";
  try {
    const o = await open();
    if (!o.ok) return o.summary;
    environment = o.environment;
    return summarizeInsights(await o.repo.insights(), o.environment);
  } catch (e) {
    return tablesMissing(e) ? { state: "tables_missing", environment } : { state: "unavailable" };
  }
}
/** The dashboard page asks twice (summary and Orchestrator); `cache` makes that one read per request. */
export const getAmazonSummary: () => Promise<AmazonSummary | null> = cache(summaryOnce);

export type ProductListingLinks =
  | { state: "ready"; environment: "sandbox" | "production"; simulated: boolean; links: Record<string, SkuMatch> }
  | { state: "not_configured" | "tables_missing" | "unavailable"; links: Record<string, never> };

/** Matches each catalogue product to the synced Amazon listings of this organisation by SKU, at read time. See `matchProductsToListings` for the rules. */
export async function getProductListingLinks(products: { id: string; sku: string | null | undefined }[]): Promise<ProductListingLinks | null> {
  if (!(await isLiveOrg())) return null;
  try {
    const o = await open();
    if (!o.ok) return { state: o.summary.state === "not_configured" ? "not_configured" : "unavailable", links: {} };
    const listings = await o.repo.products();
    return { state: "ready", environment: o.environment, simulated: o.environment === "sandbox", links: Object.fromEntries(matchProductsToListings(products, listings)) };
  } catch (e) {
    return { state: tablesMissing(e) ? "tables_missing" : "unavailable", links: {} };
  }
}
