import Link from "next/link";
import { STATUS_LABELS, clipLine, dayText } from "@/lib/b2c-ui";
import { ENQUIRY_STATUSES } from "@/types/enquiry";
import type { B2cEnquirySummary } from "@/lib/b2c-summary";
import { DashboardCard, EmptyState, SectionHeader } from "./ui";

/** Live dashboard: what is stored for customer enquiries. Read-only counts; every state is shown for what it is, and nothing is invented or scored.
 *  Nothing here means a message reached a customer: the app never sends one. */
export function B2cEnquiryCard({ summary }: { summary: B2cEnquirySummary }) {
  const header = <SectionHeader title="Customer enquiries" href="/b2c" linkLabel="Open B2C" />;
  if (summary.state === "not_set_up") return <DashboardCard>{header}<EmptyState title="Enquiries are not set up in this database yet" hint="The enquiry tables have not been installed, so there is nothing to show yet." /></DashboardCard>;
  if (summary.state === "unavailable") return <DashboardCard>{header}<EmptyState title="Enquiries are unavailable right now" hint="They could not be read. The rest of the dashboard is not affected. Try again shortly." /></DashboardCard>;
  if (summary.state === "empty") return <DashboardCard>{header}<EmptyState title="No enquiries logged yet" hint="Log what a customer asked on the B2C page and it appears here." /></DashboardCard>;
  const s = summary;
  const atLeast = s.capped ? " (at least)" : "";
  return (
    <DashboardCard>
      {header}
      <div className="grid three" style={{ marginBottom: 14 }}>
        <div><div className="muted">Need a person{atLeast}</div><div className="serif" style={{ fontSize: 34 }} data-testid="enq-need">{s.needingAction}</div></div>
        <div><div className="muted">Awaiting approval</div><div className="serif" style={{ fontSize: 34 }} data-testid="enq-approval">{s.awaitingApproval}</div></div>
        <div><div className="muted">Follow-ups overdue</div><div className="serif" style={{ fontSize: 34 }} data-testid="enq-overdue">{s.followUps ? s.followUps.overdue : "–"}</div></div>
      </div>
      <p className="muted" style={{ margin: "0 0 12px", fontSize: 13 }}>
        {ENQUIRY_STATUSES.map((st) => `${STATUS_LABELS[st]} ${s.byStatus[st]}`).join(" · ")}.
        {s.followUps ? ` ${s.followUps.open} open follow-up${s.followUps.open === 1 ? "" : "s"}.` : " Follow-ups could not be read."}
      </p>
      {s.longestWaiting
        ? (
          <div className="card" style={{ padding: 14, boxShadow: "none" }}>
            <div className="eyebrow">Waiting longest for a person · {STATUS_LABELS[s.longestWaiting.status]} · since {dayText(s.longestWaiting.since)}</div>
            <Link className="link" href={`/b2c?enquiry=${s.longestWaiting.id}`} style={{ fontWeight: 600 }}>{clipLine(s.longestWaiting.subject)}</Link>
          </div>
        )
        : <p className="muted" style={{ margin: 0 }}>Nothing is waiting on a person right now.</p>}
      <p className="muted" style={{ margin: "12px 0 0", fontSize: 12 }}>Counts of what is recorded. The app never sends a message to a customer.</p>
    </DashboardCard>
  );
}
