import { isLiveOrg } from "@/lib/auth/access";
import { can } from "@/lib/auth/roles";
import { getAuthUser } from "@/lib/auth/session";
import { CONSENT_WARNING, KIND_LABELS, THRESHOLDS } from "@/lib/b2c-opportunities";
import type { Metadata } from "next";
import Link from "next/link";
import { getActionLinks, getB2cOpportunities, getConversations } from "@/services";
import { classifyIntent } from "@/lib/b2c-agent";
import { suggestedReplyFor } from "@/lib/agent-logic";
import { QueueButton } from "@/components/agent-actions";
import { PageHeader, DashboardCard, SectionHeader, FilterBar, EmptyState, Avatar, StatusBadge, SimBadge, Tabs } from "@/components/ui";
import { ConversationList } from "@/components/domain";
import { B2CAgentPanel } from "@/components/b2c-agent-panel";
import { EnquiryWorkspace, NewEnquiryForm } from "@/components/enquiry-panels";
import { InstagramSimulator } from "@/components/instagram-simulator";
import { simulatorAllowed } from "@/lib/b2c-auto/simulator-guard";
import { PurchaseIntentBadge } from "@/components/enquiry-reading";
import { PAGE_SIZE, SOURCE_LABELS, STATUS_FILTERS, STATUS_LABELS, STATUS_TONE, clipLine, readEnquiryFilters, whenText } from "@/lib/b2c-ui";
import { getEnquiryList, getEnquiryPage } from "@/services/b2c-view";
import { FaqManager } from "@/components/faq-panel";
import { FaqNotSetUpError, listFaqs } from "@/services/b2c-faq";

export const metadata: Metadata = { title: "B2C Sales" };

const OPTIONS = [
  { id: "all", label: "All" }, { id: "new", label: "New" }, { id: "ai_replied", label: "AI replied" },
  { id: "needs_human", label: "Needs human" }, { id: "resolved", label: "Resolved" },
];

/** Opportunities tab: customers worth a follow-up, from the organisation's own saved customers and orders. Nothing is sent. */
async function Opportunities() {
  const canQueue = can((await getAuthUser())?.role, "agents:run");
  const [opps, links] = await Promise.all([getB2cOpportunities(), getActionLinks()]);
  return (
    <div className="stack">
      <DashboardCard tint>
        <p style={{ margin: 0, fontWeight: 500 }}>{CONSENT_WARNING}</p>
        <p className="muted" style={{ margin: "6px 0 0", fontSize: 13 }}>
          The app does not record whether a customer agreed to be contacted, and approving a draft is not proof that they did. Nothing is sent from here: check permission yourself, then send outside the app.
        </p>
      </DashboardCard>
      <DashboardCard>
        <SectionHeader title={`Follow-up opportunities (${opps.length})`} />
        {opps.length ? (
          <div className="list">
            {opps.map((o) => (
              <div key={o.customerId} className="list-item" style={{ alignItems: "flex-start" }}>
                <div className="body">
                  <div className="title"><Link className="link" href={`/customers/${o.customerId}`}>{o.customerName}</Link></div>
                  <div className="sub">{KIND_LABELS[o.kind]} · {o.reason}</div>
                  {o.flags.includes("contact_incomplete") && <div className="sub" style={{ color: "var(--danger)" }}>No usable email or phone recorded. Add contact details to draft a message.</div>}
                </div>
                <div className="meta">
                  {o.draftable && canQueue
                    ? <QueueButton agent="b2c" refId={o.customerId} label="Draft follow-up" link={links[`b2c:${o.customerId}`]} live />
                    : <span className="badge plain">{o.kind === "review_returned" ? "Review by a person" : o.draftable ? "View only" : "Flag only"}</span>}
                </div>
              </div>
            ))}
          </div>
        ) : <EmptyState title="No follow-up opportunities right now" hint="Opportunities appear when customers have saved orders in the ranges below. Record or import orders under Customers." />}
        <p className="muted" style={{ fontSize: 12, marginTop: 14 }}>
          Provisional rules, to be confirmed with the client before operational use. They look at each customer&apos;s most recent order, counted from the order date: new for more than {THRESHOLDS.unpaidAfter} days; delivered {THRESHOLDS.repeat.min} to {THRESHOLDS.repeat.max} days ago (repeat purchase); more than {THRESHOLDS.winBackAfter} days ago (win-back). Returned or cancelled orders are flagged for a person, not nudged. Post-delivery check-ins are switched off: the app records the order date, not the delivery date.
        </p>
      </DashboardCard>
    </div>
  );
}

const TABS = [{ id: "enquiries", label: "Enquiries" }, { id: "faqs", label: "Approved FAQs" }, { id: "opportunities", label: "Follow-up opportunities" }];
const SETUP_HINT = "The database migrations for enquiries have not been applied yet, so there is nothing to show. Nothing is lost: apply them (see docs/B2C_SALES_AGENT.md) and this screen starts working.";

/** The enquiry list: newest activity first, a status filter and paging, all kept in the URL. */
async function EnquiryList({ q, canWrite }: { q: { status?: string; offset?: string }; canWrite: boolean }) {
  const filters = readEnquiryFilters(q);
  const view = await getEnquiryList(filters);
  const keep = (extra: Record<string, string>) => new URLSearchParams({ ...(filters.status === "all" ? {} : { status: filters.status }), ...extra }).toString();
  return (
    <div className="stack">
      {canWrite && simulatorAllowed({ NODE_ENV: process.env.NODE_ENV }) && <InstagramSimulator />}
      {canWrite && <NewEnquiryForm />}
      <DashboardCard flush>
        <div style={{ padding: "22px 22px 0" }}>
          <SectionHeader title="Customer enquiries" />
          <FilterBar base="/b2c" param="status" options={STATUS_FILTERS} active={filters.status} />
        </div>
        {view?.state === "not_set_up" && <EmptyState title="Enquiries are not set up yet" hint={SETUP_HINT} />}
        {view?.state === "unavailable" && <EmptyState title="Enquiries are unavailable right now" hint="The list could not be read. Please try again in a moment." />}
        {view?.state === "ready" && (view.items.length === 0
          ? <EmptyState title={filters.status === "all" ? "No enquiries logged yet" : `No ${STATUS_LABELS[filters.status].toLowerCase()} enquiries`} hint={canWrite ? "Log the first enquiry above." : "Enquiries logged by your team appear here."} />
          : (
            <div className="list" style={{ padding: "0 22px" }}>
              {view.items.map((e) => (
                <Link key={e.id} href={`/b2c?enquiry=${e.id}`} className="list-item">
                  <div className="body">
                    <div className="title">{clipLine(e.subject)}</div>
                    <div className="sub">{e.customerName ?? "No customer linked"} · {SOURCE_LABELS[e.source]} · last activity {whenText(e.lastMessageAt)}</div>
                  </div>
                  <div className="meta"><PurchaseIntentBadge show={e.purchaseIntent} /> <span className={`badge ${STATUS_TONE[e.status]}`}>{STATUS_LABELS[e.status]}</span></div>
                </Link>
              ))}
            </div>
          ))}
        {view?.state === "ready" && (filters.offset > 0 || view.page.hasMore) && (
          <div className="row" style={{ gap: 12, padding: "14px 22px 20px" }}>
            {filters.offset > 0 && <Link className="link" href={`/b2c?${keep(filters.offset - PAGE_SIZE > 0 ? { offset: String(filters.offset - PAGE_SIZE) } : {})}`}>← Newer</Link>}
            {view.page.hasMore && <Link className="link" href={`/b2c?${keep({ offset: String(filters.offset + PAGE_SIZE) })}`}>Older →</Link>}
          </div>
        )}
      </DashboardCard>
    </div>
  );
}

/** The approved FAQs the agent may use. A missing table (migration not applied) is said plainly; the agent still works from the catalogue. */
async function FaqScreen({ canWrite, canApprove }: { canWrite: boolean; canApprove: boolean }) {
  let faqs: Awaited<ReturnType<typeof listFaqs>> | null = null;
  let state: "ready" | "not_set_up" | "unavailable" = "ready";
  try { faqs = await listFaqs(); } catch (e) { state = e instanceof FaqNotSetUpError ? "not_set_up" : "unavailable"; }
  if (state === "not_set_up") return <EmptyState title="FAQs are not set up yet" hint="The database migration for FAQs has not been applied yet. Until it is, the AI agent answers only from approved products and hands everything else to you." />;
  if (state === "unavailable" || !faqs) return <EmptyState title="FAQs are unavailable right now" hint="They could not be read. Please try again in a moment." />;
  return <FaqManager faqs={faqs} canWrite={canWrite} canApprove={canApprove} />;
}

/** One enquiry. A missing, other-organisation or malformed id is "not found"; a missing migration or a failed read is said plainly. */
async function EnquiryScreen({ id, canWrite }: { id: string; canWrite: boolean }) {
  const view = await getEnquiryPage(id);
  return (
    <div className="stack">
      <p style={{ margin: 0 }}><Link className="link" href="/b2c">← All enquiries</Link></p>
      {view?.state === "ready" && <EnquiryWorkspace detail={view.detail} customer={view.customer} productName={view.productName} canWrite={canWrite} />}
      {view?.state === "not_found" && <EmptyState title="Enquiry not found" hint="It may have been logged by another organisation, or the link is wrong." />}
      {view?.state === "not_set_up" && <EmptyState title="Enquiries are not set up yet" hint={SETUP_HINT} />}
      {view?.state === "unavailable" && <EmptyState title="This enquiry is unavailable right now" hint="It could not be read. Please try again in a moment." />}
    </div>
  );
}

/** A real organisation: enquiries (the working screens) and follow-up opportunities. No sample conversations; nothing is ever sent to a customer. */
async function LiveB2C({ q }: { q: { status?: string; offset?: string; enquiry?: string; tab?: string } }) {
  const role = (await getAuthUser())?.role;
  const canWrite = can(role, "enquiries:write");
  const tab = q.tab === "opportunities" ? "opportunities" : q.tab === "faqs" ? "faqs" : "enquiries";
  return (
    <div className="stack">
      <PageHeader eyebrow="B2C Sales Agent" title="B2C Sales" subtitle="Log customer enquiries, draft replies with AI from your approved products and FAQs, and follow up. A person reviews, approves and sends every message; the app never contacts a customer." />
      {!q.enquiry && <Tabs base="/b2c" tabs={TABS} active={tab} />}
      {q.enquiry ? <EnquiryScreen id={q.enquiry} canWrite={canWrite} /> : tab === "enquiries" ? <EnquiryList q={q} canWrite={canWrite} /> : tab === "faqs" ? <FaqScreen canWrite={canWrite} canApprove={can(role, "approvals:decide")} /> : <Opportunities />}
    </div>
  );
}

export default async function B2CPage({ searchParams }: { searchParams: Promise<{ status?: string; c?: string; offset?: string; enquiry?: string; tab?: string }> }) {
  if (await isLiveOrg()) return <LiveB2C q={await searchParams} />;
  const { status = "all", c } = await searchParams;
  const [all, links] = await Promise.all([getConversations(), getActionLinks()]);
  const rows = status === "all" ? all : all.filter((e) => e.status === status);
  const selected = all.find((e) => e.id === c) ?? rows[0];
  const intent = selected ? classifyIntent(selected.message) : null;

  return (
    <div className="stack">
      <PageHeader eyebrow="B2C Sales Agent" title="B2C Sales" subtitle="Instagram enquiries answered by your AI sales agent, with human handover when it matters." />
      <B2CAgentPanel />
      <FilterBar base="/b2c" param="status" options={OPTIONS} active={status} />
      <div className="grid two">
        <DashboardCard>
          <SectionHeader title={`Enquiries (${rows.length})`} extra={<SimBadge>SAMPLE conversations</SimBadge>} />
          {rows.length ? <ConversationList items={rows} /> : <EmptyState title="No enquiries match this filter" hint="Try another status." />}
        </DashboardCard>
        <DashboardCard>
          {selected ? (
            <>
              <div className="row" style={{ marginBottom: 14 }}>
                <Avatar name={selected.customer} />
                <div style={{ flex: 1 }}>
                  <b style={{ fontWeight: 500 }}>{selected.customer}</b>
                  <div className="muted" style={{ fontSize: 12.5 }}>{selected.handle} · {selected.product}</div>
                </div>
                <StatusBadge status={selected.status} />
              </div>
              {selected.messages.map((m) => (
                <div key={m.id} className={`bubble ${m.from === "customer" ? "" : "out"}`}>
                  {m.text}<div className="muted" style={{ fontSize: 11, marginTop: 4 }}>{m.from === "customer" ? "Customer" : m.from === "ai" ? "AI draft" : "Team"} · {m.time}</div>
                </div>
              ))}
              <div style={{ marginTop: 16 }}>
                <div className="eyebrow">Suggested reply (simulated, not sent)</div>
                <div className="bubble out" style={{ maxWidth: "100%", whiteSpace: "pre-wrap" }}>{suggestedReplyFor(selected)}</div>
                <p className="muted" style={{ fontSize: 12, margin: "6px 0 10px" }}>
                  Intent: {intent?.intent.replace(/_/g, " ")} ({Math.round((intent?.confidence ?? 0) * 100)}%, rule-based). Related product: {selected.product}.
                </p>
                <QueueButton agent="b2c" refId={selected.id} label="Send reply to approval (demo)" link={links[`b2c:${selected.id}`]} />
              </div>
              <p style={{ marginTop: 14 }}><Link className="link" href={`/customers/${selected.customerId}`}>Open customer record</Link></p>
            </>
          ) : <EmptyState title="Select a conversation" />}
        </DashboardCard>
      </div>
    </div>
  );
}
