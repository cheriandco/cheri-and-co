import Link from "next/link";
import type { AmazonSummary } from "@/lib/amazon/summary";
import { DashboardCard, EmptyState, SectionHeader } from "./ui";

/** Live dashboard: what is actually stored for Amazon (A-1). Read-only; every state is shown for what it is, and nothing here is invented or scored. */
export function AmazonSummaryCard({ summary }: { summary: AmazonSummary }) {
  const header = <SectionHeader title="Amazon intelligence" href="/amazon" />;
  const note = (s: Extract<AmazonSummary, { simulated: boolean }>) => s.simulated
    ? <p className="muted" style={{ margin: "0 0 12px", fontSize: 12.5 }}><span className="badge champagne plain">SIMULATED · Amazon sandbox test data</span> Not your real sales.</p>
    : null;

  if (summary.state === "not_configured") return <DashboardCard>{header}<EmptyState title="Amazon is not connected" hint="The seller account is not configured on the server, so there is nothing to show yet." /></DashboardCard>;
  if (summary.state === "tables_missing") return <DashboardCard>{header}<EmptyState title="Amazon is not set up in this database yet" hint="The Amazon tables have not been installed, so there is nothing to show yet." /></DashboardCard>;
  if (summary.state === "unavailable") return <DashboardCard>{header}<EmptyState title="Amazon insights are unavailable right now" hint="They could not be read. The rest of the dashboard is not affected. Try again shortly." /></DashboardCard>;
  if (summary.state === "empty") {
    return <DashboardCard>{header}{note(summary)}<EmptyState title="No Amazon insights yet" hint="Amazon is set up, but no insights have been generated. They appear after a sync and an insight run on the Amazon page." action={<Link className="btn" href="/amazon">Open Amazon Intelligence</Link>} /></DashboardCard>;
  }
  const s = summary;
  return (
    <DashboardCard>
      {header}
      {note(s)}
      <div className="grid three" style={{ marginBottom: 14 }}>
        <div><div className="muted">Insights{s.capped ? " (at least)" : ""}</div><div className="serif" style={{ fontSize: 34 }}>{s.total}</div></div>
        <div><div className="muted">Open</div><div className="serif" style={{ fontSize: 34 }}>{s.open}</div></div>
        <div><div className="muted">Needing action</div><div className="serif" style={{ fontSize: 34 }}>{s.bySeverity.act}</div></div>
      </div>
      <p className="muted" style={{ margin: "0 0 12px", fontSize: 13 }}>
        Urgency: {s.bySeverity.act} act · {s.bySeverity.watch} watch · {s.bySeverity.info} info. Status: {s.byStatus.draft} open · {s.byStatus.submitted} sent to Approvals · {s.byStatus.dismissed} dismissed.
      </p>
      {s.top
        ? (
          <div className="card" style={{ padding: 14, boxShadow: "none" }}>
            <div className="eyebrow">Most urgent open insight · {s.top.kind.replace(/_/g, " ")} · {s.top.severity}</div>
            <div style={{ fontWeight: 600 }}>{s.top.title}</div>
            <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>{s.top.summary}</div>
            <div style={{ fontSize: 13, marginTop: 6 }}>Suggested action for a person: {s.top.recommendation}</div>
          </div>
        )
        : <p className="muted" style={{ margin: 0 }}>No open insights: every one has been sent to Approvals or dismissed.</p>}
    </DashboardCard>
  );
}
