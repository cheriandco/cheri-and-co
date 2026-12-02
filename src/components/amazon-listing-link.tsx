import Link from "next/link";
import { SKU_MATCH_LABEL, type SkuMatch } from "@/lib/amazon/sku-match";

/** Product page: the Amazon listing matched by SKU at read time (A-1). Display only; nothing is stored on either record. */
export function AmazonListingCell({ match, compact = false }: { match: SkuMatch | undefined; compact?: boolean }) {
  const m: SkuMatch = match ?? { status: "unlinked" };
  if (m.status === "linked") {
    const l = m.listing;
    const issues = l.issueErrorCount + l.issueWarningCount;
    return (
      <span>
        <Link href="/amazon?tab=products">{l.asin ?? l.sellerSku}</Link>
        {!compact && l.title ? <> · {l.title}</> : null}
        <small>{l.listingStatus.length ? l.listingStatus.join(", ") : "status unknown"}{issues ? ` · ${l.issueErrorCount} error${l.issueErrorCount === 1 ? "" : "s"}, ${l.issueWarningCount} warning${l.issueWarningCount === 1 ? "" : "s"}` : ""}{!compact && l.price !== null ? ` · listed at ${l.currencyCode ?? ""} ${l.price}`.replace("  ", " ") : ""}</small>
      </span>
    );
  }
  if (m.status === "ambiguous") return <span title="More than one listing or product has this SKU, so none is linked.">{SKU_MATCH_LABEL.ambiguous}<small>{m.candidates} candidates, none linked</small></span>;
  return <span className="muted">{SKU_MATCH_LABEL[m.status]}</span>;
}

export function AmazonListingUnavailable({ state }: { state: "not_configured" | "tables_missing" | "unavailable" | "ready" }) {
  return <span className="muted">{state === "not_configured" ? "Amazon is not connected" : state === "tables_missing" ? "Amazon is not set up in this database yet" : "Amazon listings are unavailable right now"}</span>;
}
