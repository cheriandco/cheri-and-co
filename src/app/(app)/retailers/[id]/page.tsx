import type { Metadata } from "next";
import { isLiveOrg } from "@/lib/auth/access";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ExternalLink } from "lucide-react";
import { can } from "@/lib/auth/roles";
import { getAuthUser } from "@/lib/auth/session";
import { getActionLinks, getActivities, getAssignableMembers, getDeals, getLeadSource, getRetailer, getTasks } from "@/services";
import { followUpFor, qualificationFactors } from "@/lib/agent-logic";
import { whatsappDraftFor, whatsappLink } from "@/lib/whatsapp-link";
import { QueueButton } from "@/components/agent-actions";
import { FactorList } from "@/components/agent-views";
import { PageHeader, DashboardCard, EmptyState, SectionHeader, SimBadge, StatusBadge } from "@/components/ui";
import { ActivityTimeline, LeadScore, LeadTemperature } from "@/components/domain";
import { LeadWorkspace } from "@/components/lead-panels";
import { isUnscored, sourceLabel } from "@/lib/b2b-lead-ui";
import { RecordForm } from "@/components/record-form";
import { RETAILER_FIELDS } from "@/lib/forms";
import { STAGE_LABELS } from "@/lib/agents";

export const metadata: Metadata = { title: "Retailer" };

/** A retailer field that was never filled in is shown as "Not recorded"; the edit form should start blank, not with that text. */
const unrecorded = (v: string) => (v === "Not recorded" ? "" : v);

export default async function RetailerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const live = await isLiveOrg();
  const canEdit = live && can((await getAuthUser())?.role, "pipeline:write");
  const canQueue = live && can((await getAuthUser())?.role, "agents:run");
  const r = await getRetailer(id);
  if (!r) notFound();
  const [tasks, activities, links, source] = await Promise.all([getTasks(), getActivities(), getActionLinks(), getLeadSource(r.leadId ?? "")]);
  const follow = followUpFor(r);
  const myTasks = tasks.filter((t) => t.href === `/retailers/${id}`);

  return (
    <div className="stack">
      <PageHeader eyebrow={r.category} title={r.business} subtitle={r.location} actions={<LeadTemperature r={r} />} />
      <div className="grid two">
        <div className="stack">
          <DashboardCard>
            <SectionHeader title="Business" />
            <dl className="kv">
              <dt>Contact</dt><dd>{r.contact}</dd>
              <dt>Email</dt><dd>{r.email}</dd>
              <dt>Phone</dt><dd>{r.phone}{live && whatsappLink(r.phone) && <> · <a className="link" href={whatsappLink(r.phone, whatsappDraftFor(r))!} target="_blank" rel="noopener noreferrer">Open WhatsApp (you press send)</a></>}</dd>
              <dt>Instagram</dt><dd>{r.instagram}</dd>
              <dt>Website</dt><dd>{r.website}</dd>
              <dt>Google Maps</dt><dd><a className="link" href={r.mapsUrl} target="_blank" rel="noopener noreferrer">Open map <ExternalLink size={12} /></a></dd>
            </dl>
          </DashboardCard>
          {canEdit && (
            <DashboardCard>
              <SectionHeader title="Edit retailer" />
              <RecordForm id={`edit-${r.id}`} fields={RETAILER_FIELDS} endpoint={`/api/retailers/${r.id}`} method="PATCH" submitLabel="Save changes" savedText="Retailer saved."
                initial={{
                  business: r.business, location: r.location, category: r.category, contact: unrecorded(r.contact), email: unrecorded(r.email), phone: unrecorded(r.phone),
                  instagram: unrecorded(r.instagram), website: unrecorded(r.website), qualification: r.qualification,
                }}
                invalidHint="Check the fields: a business name is required, and the other fields must not be too long." />
            </DashboardCard>
          )}
          <DashboardCard>
            <SectionHeader title="Qualification" />
            <dl className="kv">
              <dt>Lead score</dt><dd><LeadScore r={r} />{live && r.scoring && <span className="muted" style={{ fontSize: 12, marginLeft: 8 }}>{isUnscored(r) ? "Saved when the retailer details are next saved." : `${r.scoring.earned} of ${r.scoring.maximum} points`}</span>}</dd>
              {live && <><dt>Temperature</dt><dd><LeadTemperature r={r} /></dd><dt>Source</dt><dd>{sourceLabel(source)}</dd></>}
              <dt>Pipeline stage</dt><dd>{STAGE_LABELS[r.stage]} · <Link className="link" href="/crm?tab=pipeline">Open board</Link></dd>
              <dt>Notes</dt><dd>{r.qualification}</dd>
            </dl>
          </DashboardCard>
          {!live && (
          <DashboardCard>
            <SectionHeader title="Qualification factors" extra={<SimBadge>SAMPLE · rule-based</SimBadge>} />
            <FactorList factors={qualificationFactors(r)} />
          </DashboardCard>
          )}
          {live && r.scoring && (
          <DashboardCard>
            <SectionHeader title="Why this score" />
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
              {r.scoring.factors.map((f) => (
                <li key={f.label}>{!f.measurable ? "–" : f.ok ? "✓" : "✗"} <b style={{ fontWeight: 500 }}>{f.label}</b> <span className="muted">· {f.measurable ? `${f.earned} of ${f.points} points. ` : ""}{f.note}</span></li>
              ))}
            </ul>
            <p className="muted" style={{ fontSize: 12, margin: "10px 0 0" }}>{isUnscored(r) ? `Not scored yet. These details would give ${r.scoring.computedScore}.` : `${r.scoring.earned} of ${r.scoring.maximum} measurable points.`} Missing details earn nothing.</p>
          </DashboardCard>
          )}
          {live && (
          <DashboardCard>
            <SectionHeader title="WhatsApp outreach draft" />
            <p style={{ margin: "0 0 8px", fontSize: 13, whiteSpace: "pre-wrap" }}>{whatsappDraftFor(r)}</p>
            <p className="muted" style={{ margin: "0 0 10px", fontSize: 12 }}>Edit it in WhatsApp before sending. The app never sends it: you press send. No wholesale prices go in a first message.</p>
            {whatsappLink(r.phone, whatsappDraftFor(r)) ? <a className="btn primary" href={whatsappLink(r.phone, whatsappDraftFor(r))!} target="_blank" rel="noopener noreferrer">Open in WhatsApp</a> : <p className="muted" style={{ margin: 0 }}>No usable phone number is recorded, so there is nothing to open. Add one by editing the lead.</p>}
          </DashboardCard>
          )}
          {(!live || canQueue) && (
          <DashboardCard tint>
            <SectionHeader title="Recommended follow-up" extra={live ? undefined : <SimBadge />} />
            <p style={{ margin: "0 0 4px", fontWeight: 500 }}>{follow.title}</p>
            <p className="muted" style={{ margin: "0 0 12px", fontSize: 13 }}>{follow.reason} Drafting sends nothing: a plain template email waits in Approvals for a person to review{live ? " and edit" : ""}.</p>
            <QueueButton agent="b2b" refId={r.id} label={live ? "Draft follow-up email" : "Draft follow-up email (demo)"} link={links[`b2b:${r.id}`]} live={live} />
          </DashboardCard>
          )}
        </div>
        <div className="stack">
          {live && r.leadId && <LeadWorkspace leadId={r.leadId} initialStage={r.stage} canWrite={!!canEdit} canCorrectHandoff={live && can((await getAuthUser())?.role, "handoff:correct")} owner={(await getDeals()).find((d) => d.retailerId === r.id)?.owner ?? "Unassigned"} members={canEdit ? await getAssignableMembers() : []} />}
          {live && !r.leadId && <DashboardCard><EmptyState title="No lead is linked to this retailer" hint="Tasks, interactions and the stage need a lead." /></DashboardCard>}
          {!live && <>
          <DashboardCard>
            <SectionHeader title="Tasks" href="/tasks" />
            {myTasks.length ? myTasks.map((t) => <div key={t.id} className="list-item"><div className="body"><div className="title">{t.title}</div><div className="sub">{t.due}</div></div><StatusBadge status={t.status} /></div>) : <p className="muted">No open tasks.</p>}
          </DashboardCard>
          <DashboardCard>
            <SectionHeader title="Activity timeline" />
            <ActivityTimeline items={activities.filter((a) => a.ref === id)} />
          </DashboardCard>
          </>}
        </div>
      </div>
    </div>
  );
}
