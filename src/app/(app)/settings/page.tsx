import type { Metadata } from "next";
import { getCurrentUser } from "@/services";
import { authRequired } from "@/lib/auth/mode";
import { isSupabaseConfigured } from "@/lib/supabase/config";
import { PageHeader, DashboardCard, SectionHeader } from "@/components/ui";
import { AGENT_NAMES } from "@/lib/agents";

export const metadata: Metadata = { title: "Settings" };

/** Honest status. A real (non-demo) organisation reads and writes its own tasks, approvals, customers, retailers, leads, enquiries and products in the database;
 *  sample data is shown only to demo organisations. Nothing here contacts a customer. */
function supabaseStatus(): string {
  if (authRequired()) return "Sign-in and organisation access active. A real organisation's customers, retailers, leads, tasks, approvals, B2C enquiries and products come from the database. Sample data is shown only to demo organisations.";
  if (isSupabaseConfigured()) return "Configured, but sign-in is off (demo mode). Agent data is SAMPLE data";
  return "Not connected: sample data is active";
}

const integrations = (): string[][] => [
  ["Supabase (accounts and database)", supabaseStatus(), ""],
  ["WhatsApp", "Manual only: a button opens WhatsApp with a drafted message and a person presses send. Nothing is sent by this app.", ""],
  ["Instagram", "Not connected. Only a simulator for testing replies exists; no message is ever sent to Instagram.", ""],
  ["Tally Prime", "Not connected. Tally remains the record for inventory, orders and accounting.", ""],
];

/** Active agents in this handover. The other two of the five keep their identity but are parked, never shown as operational. */
const DELIVERED_AGENTS = new Set(["b2c", "b2b", "crm"]);

export default async function SettingsPage() {
  const user = await getCurrentUser();
  return (
    <div className="stack">
      <PageHeader eyebrow="Workspace" title="Settings" subtitle="Profile, access and integrations." />
      <div className="grid even">
        <DashboardCard>
          <SectionHeader title="Profile" />
          <dl className="kv"><dt>Name</dt><dd>{user.name}</dd><dt>Email</dt><dd>{user.email}</dd><dt>Role</dt><dd>{user.role}</dd></dl>
          <p className="muted" style={{ marginTop: 16, fontSize: 12.5 }}>{authRequired() ? "Signed-in account. Role and organisation come from the database." : "Sample profile for this demonstration. Set AUTH_MODE=required to turn on sign-in and role-based access."}</p>
        </DashboardCard>
        <DashboardCard>
          <SectionHeader title="Integrations" />
          <div className="list">{integrations().map(([n, s, t]) => <div className="list-item" key={n}><div className="body"><div className="title">{n}</div><div className="sub">{s}</div></div><span className={`badge ${t}`}>{t ? "Attention" : n.startsWith("Supabase") && authRequired() ? "Sign-in only" : "Not connected"}</span></div>)}</div>
        </DashboardCard>
        <DashboardCard>
          <SectionHeader title="AI agents" />
          <p className="muted" style={{ marginBottom: 10 }}>Three active agents report to the Business Orchestrator, a coordination layer (not a sixth agent). Amazon Intelligence and Content & Marketing are parked. They prepare drafts and recommendations; a person approves anything sensitive and sends every message. No agent runs as a background service.</p>
          <div className="list">{(Object.entries(AGENT_NAMES) as [string, string][]).map(([key, name]) => <div className="list-item" key={key}><div className="body"><div className="title">{name}</div></div>{DELIVERED_AGENTS.has(key) ? <span className="badge champagne">Active · drafts only</span> : <span className="badge plain">Parked · not connected</span>}</div>)}</div>
        </DashboardCard>
      </div>
    </div>
  );
}
