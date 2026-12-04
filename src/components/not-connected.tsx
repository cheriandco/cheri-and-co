import { DashboardCard, PageHeader } from "./ui";

/** Shown to a live (non-demo) organisation on pages whose data has not been moved into the database yet.
 *  It never falls back to sample data: mixing sample and live records would mislead. */
export function NotConnected({ title }: { title: string }) {
  return (
    <div className="stack">
      <PageHeader eyebrow="Not connected yet" title={title} subtitle="This section is not connected to your database yet." />
      <DashboardCard>
        <p className="muted" style={{ fontSize: 13.5 }}>
          Your workspace is live, so the built-in sample data is hidden. Tasks and Approvals are connected now; this section is
          added in a later step. Nothing here has been lost.
        </p>
      </DashboardCard>
    </div>
  );
}

/** Amazon Intelligence and Content & Marketing keep their place in the five-agent architecture but are parked:
 *  nothing here is built, connected or operational, for any organisation. */
export function ParkedAgent({ title, role }: { title: string; role: string }) {
  return (
    <div className="stack">
      <PageHeader eyebrow="Parked agent" title={title} subtitle="Part of the planned architecture. Not active in this handover." />
      <DashboardCard>
        <p className="muted" style={{ fontSize: 13.5 }}>
          <b>Planned role:</b> {role}
        </p>
        <p className="muted" style={{ fontSize: 13.5 }}>
          This agent is parked. It is not connected to any outside system, produces no data, and is not coordinated by the AI Business Orchestrator.
          The three active agents are B2C Sales, B2B Lead and CRM &amp; Sales Ops.
        </p>
      </DashboardCard>
    </div>
  );
}
