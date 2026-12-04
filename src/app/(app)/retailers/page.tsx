import type { Metadata } from "next";
import Link from "next/link";
import { isLiveOrg } from "@/lib/auth/access";
import { can } from "@/lib/auth/roles";
import { getAuthUser } from "@/lib/auth/session";
import { getRetailers } from "@/services";
import { PageHeader, DashboardCard, SectionHeader } from "@/components/ui";
import { RetailerTable } from "@/components/domain";
import { RecordForm } from "@/components/record-form";
import { ImportPanel } from "@/components/import-panel";
import { IMPORT_COLUMNS, templateCsv } from "@/lib/import";
import { RETAILER_CREATE_FIELDS } from "@/lib/forms";
import { STAGE_FILTERS, viewRetailers } from "@/lib/retailer-list";
import { STAGE_LABELS } from "@/lib/agents";

export const metadata: Metadata = { title: "Retailers" };

export default async function RetailersPage({ searchParams }: { searchParams: Promise<{ q?: string; stage?: string; page?: string }> }) {
  const sp = await searchParams;
  const canWrite = (await isLiveOrg()) && can((await getAuthUser())?.role, "pipeline:write");
  const rows = await getRetailers();
  const view = viewRetailers(rows, sp.q, sp.stage, sp.page);
  const link = (page: number) => `/retailers?${new URLSearchParams({ ...(view.query ? { q: view.query } : {}), ...(view.stage !== "all" ? { stage: view.stage } : {}), ...(page > 1 ? { page: String(page) } : {}) }).toString()}`;
  const filtered = view.query !== "" || view.stage !== "all";
  return (
    <div className="stack">
      <PageHeader eyebrow="CRM" title="Retailers" subtitle="Every boutique and gift store in your wholesale funnel." />
      {canWrite && (
        <DashboardCard>
          <SectionHeader title="Add a retailer" />
          <RecordForm id="new-retailer" fields={RETAILER_CREATE_FIELDS} endpoint="/api/retailers" method="POST" submitLabel="Add retailer" savedText="Retailer added to the pipeline." resetOnSave
            invalidHint="Check the fields: a business name is required, and the other fields must not be too long." />
        </DashboardCard>
      )}
      <DashboardCard flush>
        <form method="get" action="/retailers" className="row" style={{ gap: 10, padding: "16px 22px 0", flexWrap: "wrap" }} role="search">
          <input name="q" type="search" defaultValue={view.query} maxLength={100} placeholder="Search business, place, category, contact, email, phone" aria-label="Search retailers"
            style={{ flex: 1, minWidth: 220, font: "inherit", padding: "9px 12px", border: "1px solid var(--line-strong)", borderRadius: 10 }} />
          <select name="stage" defaultValue={view.stage} aria-label="Pipeline stage" style={{ font: "inherit", padding: "9px 12px", border: "1px solid var(--line-strong)", borderRadius: 10 }}>
            {STAGE_FILTERS.map((s) => <option key={s} value={s}>{s === "all" ? "Any stage" : s === "open" ? "Open (not won or lost)" : STAGE_LABELS[s]}</option>)}
          </select>
          <button className="btn" type="submit">Filter</button>
          {filtered && <Link className="link" href="/retailers">Clear</Link>}
        </form>
        <p className="muted" style={{ margin: "8px 22px 0", fontSize: 12.5 }} data-testid="retailer-count">
          {filtered ? `${view.total} of ${rows.length} retailers match` : `${rows.length} retailers`}
          {view.pages > 1 && ` · page ${view.page} of ${view.pages}`}
        </p>
        <RetailerTable rows={view.rows} />
        {view.pages > 1 && (
          <nav aria-label="Pages" className="row" style={{ gap: 12, padding: "12px 22px 16px" }}>
            {view.page > 1 && <Link className="link" href={link(view.page - 1)}>Previous</Link>}
            {view.page < view.pages && <Link className="link" href={link(view.page + 1)}>Next</Link>}
          </nav>
        )}
      </DashboardCard>
      {canWrite && (
        <DashboardCard>
          <SectionHeader title="Import retailers from CSV" />
          <ImportPanel resource="retailers" noun="retailers" template={templateCsv("retailers")} columns={IMPORT_COLUMNS.retailers} />
        </DashboardCard>
      )}
    </div>
  );
}
