"use client";

/** B2C enquiry screens (live organisations): log an enquiry, and work one: the conversation, the reply (draft, edit, send to Approvals, record a manual send),
 *  catalogue recommendations, follow-ups and close/reopen. Everything talks to the existing B2C enquiry API; the server decides who may do what and re-validates
 *  every value, and nothing is shown as done until the server says so. NOTHING ON THESE SCREENS SENDS A MESSAGE TO A CUSTOMER: "approved" means a person
 *  approved the wording, and "recorded as sent" is only a person's note that they sent it outside this app. */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  INTENT_LABELS, MESSAGE_STATUS_LABELS, SOURCE_LABELS, SOURCE_OPTIONS, STATUS_LABELS, STATUS_TONE, currentReply, dayText, draftOffer, failureSentence, followUpLabel, nextStep, openFollowUp,
  replyActions, whenText,
} from "@/lib/b2c-ui";
import type { Customer } from "@/types";
import type { AiAnalysis, EnquiryContext, EnquiryDetail, EnquiryFollowUp, EnquiryMessage, ProductRecommendation } from "@/types/enquiry";
import { customerText, readEnquiry } from "@/lib/b2c-requirements";
import { EnquiryReadingPanel } from "./enquiry-reading";
import { DashboardCard, EmptyState, SectionHeader } from "./ui";
import { api } from "./lead-panels";

type Notice = { kind: "ok" | "error"; text: string } | null;
const NoticeLine = ({ n }: { n: Notice }) => (
  <div aria-live="polite">{n && <p role={n.kind === "error" ? "alert" : "status"} style={{ margin: "8px 0 0", fontSize: 13, color: n.kind === "error" ? "var(--danger)" : "var(--sage)" }}>{n.text}</p>}</div>
);
const todayIso = () => new Date().toISOString().slice(0, 10);

/* ---------- log an enquiry ---------- */
export function NewEnquiryForm() {
  const router = useRouter();
  const [v, setV] = useState({ source: "instagram", message: "", name: "", email: "", phone: "", instagram: "", city: "" });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [existing, setExisting] = useState<string | null>(null);
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setV((o) => ({ ...o, [k]: e.target.value }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setNotice(null); setExisting(null);
    const hasContact = [v.email, v.phone, v.instagram].some((x) => x.trim());
    if (!v.message.trim()) { setNotice({ kind: "error", text: "Write what the customer asked." }); return; }
    if ((v.name.trim() || hasContact || v.city.trim()) && (!v.name.trim() || !hasContact)) {
      setNotice({ kind: "error", text: "To link a customer, give their name and at least one of email, phone or Instagram, or leave all the customer fields empty." }); return;
    }
    setBusy(true);
    const customer = v.name.trim() ? { name: v.name.trim(), email: v.email.trim() || undefined, phone: v.phone.trim() || undefined, instagram: v.instagram.trim() || undefined, city: v.city.trim() || undefined } : undefined;
    const r = await api<{ data?: { id: string }; warning?: string; existingId?: string }>("/api/b2c/enquiries", "POST", { source: v.source, message: v.message.trim(), ...(customer ? { customer } : {}) });
    setBusy(false);
    if (!r.ok) {
      if (r.status === 409 && r.data.existingId) setExisting(r.data.existingId);
      setNotice({ kind: "error", text: failureSentence(r) });
      return;
    }
    setV({ source: v.source, message: "", name: "", email: "", phone: "", instagram: "", city: "" });
    setNotice({ kind: "ok", text: r.data.warning ?? "Enquiry saved." });
    if (r.data.data?.id) router.push(`/b2c?enquiry=${r.data.data.id}`); else router.refresh();
  }

  return (
    <DashboardCard>
      <SectionHeader title="Log an enquiry" />
      <p className="muted" style={{ fontSize: 12.5, margin: "0 0 12px" }}>Record what a customer asked, from any channel. Nothing is sent to the customer. The text is stored in your own database; it leaves it only if you ask the AI for a reply, and then emails, phone numbers and links are removed first.</p>
      <form onSubmit={submit}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "0 16px" }}>
          <div className="field"><label htmlFor="enq-source">Where did it come from?</label>
            <select id="enq-source" value={v.source} onChange={set("source")}>{SOURCE_OPTIONS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></div>
          <div className="field"><label htmlFor="enq-name">Customer name (optional)</label><input id="enq-name" value={v.name} maxLength={120} onChange={set("name")} /></div>
          <div className="field"><label htmlFor="enq-email">Email</label><input id="enq-email" type="email" value={v.email} maxLength={254} onChange={set("email")} /></div>
          <div className="field"><label htmlFor="enq-phone">Phone</label><input id="enq-phone" value={v.phone} maxLength={30} onChange={set("phone")} /></div>
          <div className="field"><label htmlFor="enq-ig">Instagram handle</label><input id="enq-ig" value={v.instagram} maxLength={31} onChange={set("instagram")} placeholder="@handle" /></div>
          <div className="field"><label htmlFor="enq-city">City</label><input id="enq-city" value={v.city} maxLength={80} onChange={set("city")} /></div>
        </div>
        <div className="field"><label htmlFor="enq-message">What the customer wrote</label>
          <textarea id="enq-message" rows={4} value={v.message} maxLength={2000} onChange={set("message")} required /></div>
        <button type="submit" className="btn primary" disabled={busy}>{busy ? "Saving…" : "Save enquiry"}</button>
        <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>If the email, phone or Instagram matches a customer you already have, that customer is used; otherwise a new customer is added.</p>
        <NoticeLine n={notice} />
        {existing && <p style={{ margin: "6px 0 0", fontSize: 13 }}><Link className="link" href={`/b2c?enquiry=${existing}`}>Open the enquiry you already logged</Link></p>}
      </form>
    </DashboardCard>
  );
}

/* ---------- one enquiry ---------- */
const AUTHOR: Record<EnquiryMessage["generatedBy"], string> = { customer: "Customer", human: "Team", template: "Template draft", ai: "AI draft" };

export function EnquiryWorkspace({ detail, customer, productName, canWrite }: { detail: EnquiryDetail; customer: Customer | null; productName: string | null; canWrite: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [recs, setRecs] = useState<{ context: EnquiryContext; recommendations: ProductRecommendation[]; notes: string[] } | null>(null);
  const [draftNote, setDraftNote] = useState<string | null>(null);
  const closed = detail.status === "closed";
  const reply = currentReply(detail.messages);
  const actions = replyActions(reply?.status ?? null, closed);
  const offer = draftOffer(detail);
  const base = `/api/b2c/enquiries/${detail.id}`;

  /** One place for every write: busy flag, the server's own words on failure, and a refresh of the server-rendered data on success. */
  async function run<T extends object = object>(key: string, url: string, method: "POST" | "PATCH", body: unknown, okText: string): Promise<{ ok: boolean; data: T & { error?: string } }> {
    setBusy(key); setNotice(null);
    const r = await api<T & { issues?: string[] }>(url, method, body);
    setBusy(null);
    if (!r.ok) { setNotice({ kind: "error", text: failureSentence(r) }); return { ok: false, data: r.data }; }
    setNotice({ kind: "ok", text: okText });
    router.refresh();
    return { ok: true, data: r.data };
  }

  /** mode "ai": the AI agent writes it from the approved products and FAQs. mode "template": the fixed catalogue template (the safe fallback when the AI is unavailable). */
  async function draft(mode: "ai" | "template", productId?: string) {
    setDraftNote(null);
    const r = await run<{ note?: string }>(mode === "ai" ? "draft-ai" : "draft", `${base}/reply`, "POST", { mode, ...(productId ? { productId } : {}) }, offer === "regenerate" ? "Draft replaced." : "Draft created.");
    if (r.ok) setDraftNote(r.data.note ?? null);
  }
  async function showProducts() {
    setBusy("recs"); setNotice(null);
    const r = await api<{ data?: { context: EnquiryContext; recommendations: ProductRecommendation[]; catalogueNotes: string[] }; issues?: string[] }>(`${base}/recommendations`, "POST", {});
    setBusy(null);
    const d = r.data.data;
    if (!r.ok || !d) { setNotice({ kind: "error", text: failureSentence(r) }); return; }
    setRecs({ context: d.context, recommendations: d.recommendations, notes: d.catalogueNotes });
  }

  return (
    <div className="stack">
      <DashboardCard>
        <div className="row" style={{ marginBottom: 8, flexWrap: "wrap", gap: 10 }}>
          <div style={{ flex: 1, minWidth: 220 }}>
            <b style={{ fontWeight: 500 }}>{detail.subject}</b>
            <div className="muted" style={{ fontSize: 12.5 }}>
              {SOURCE_LABELS[detail.source]} · received {whenText(detail.createdAt)}
              {productName && <> · about {productName}</>}
            </div>
            <div className="muted" style={{ fontSize: 12.5 }}>
              {customer ? <>Customer: <Link className="link" href={`/customers/${customer.id}`}>{customer.name}</Link></> : "No customer linked to this enquiry."}
            </div>
          </div>
          <span className={`badge ${STATUS_TONE[detail.status]}`} data-testid="enquiry-status">{STATUS_LABELS[detail.status]}</span>
        </div>
        <p style={{ margin: 0, fontSize: 13.5 }} data-testid="next-step">{nextStep(detail)}</p>
        {canWrite && <CloseControl detail={detail} busy={busy === "close"} onToggle={() => run("close", `${base}/${closed ? "reopen" : "close"}`, "POST", {}, closed ? "Enquiry reopened." : "Enquiry closed.")} />}
        {!canWrite && <p className="muted" style={{ fontSize: 12.5, margin: "8px 0 0" }}>Your role can read enquiries but not change them.</p>}
        <NoticeLine n={notice} />
      </DashboardCard>

      <DashboardCard>
        <EnquiryReadingPanel reading={readEnquiry(customerText(detail.messages))} />
      </DashboardCard>

      <DashboardCard>
        <SectionHeader title="Conversation" />
        {detail.messages.map((m) => (
          <div key={m.id} className={`bubble ${m.direction === "inbound" ? "" : "out"}`} style={{ whiteSpace: "pre-wrap" }}>
            {m.body}
            <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
              {m.direction === "inbound" ? "Customer" : AUTHOR[m.generatedBy]} · {whenText(m.createdAt)}
              {m.direction === "outbound" && <> · {MESSAGE_STATUS_LABELS[m.status]}</>}
            </div>
          </div>
        ))}
      </DashboardCard>

      <ReplyPanel detail={detail} canWrite={canWrite} actions={actions} offer={offer} reply={reply} busy={busy} draftNote={draftNote} onDraft={(mode) => draft(mode)}
        onSave={(body) => run("edit", `${base}/messages/${reply?.id}/edit`, "POST", { body }, "Wording saved.")}
        onSubmit={() => run("submit", `${base}/messages/${reply?.id}/submit`, "POST", {}, "Sent to Approvals. Nothing has gone to the customer.")}
        onMarkSent={() => run("sent", `${base}/messages/${reply?.id}/mark-sent`, "POST", {}, "Recorded as sent by you.")} />

      <AiAnalysisPanel analysis={detail.aiAnalysis ?? null} replyId={reply?.id ?? null} />

      <RecommendationsPanel recs={recs} busy={busy === "recs"} canDraft={canWrite && offer !== "none"} onShow={showProducts} onDraftWith={(id) => draft("template", id)} />

      <FollowUpPanel detail={detail} canWrite={canWrite && !closed} busy={busy}
        onCreate={(b) => run("fu-new", `${base}/follow-up`, "POST", b, "Follow-up saved.")}
        onComplete={(f) => run(`fu-${f.id}`, `${base}/follow-ups/${f.id}/complete`, "POST", {}, "Follow-up marked done.")}
        onPatch={(f, b, ok) => run(`fu-${f.id}`, `${base}/follow-ups/${f.id}`, "PATCH", b, ok)} />

      <DashboardCard>
        <SectionHeader title="History" />
        {detail.history.length === 0 ? <p className="muted" style={{ margin: 0, fontSize: 13 }}>No history yet.</p> : (
          <div className="list">{detail.history.map((h, i) => <div key={`${h.at}-${i}`} className="list-item"><div className="body"><div className="title" style={{ fontWeight: 400 }}>{h.action}</div></div><div className="meta">{whenText(h.at)}</div></div>)}</div>
        )}
      </DashboardCard>
    </div>
  );
}

function CloseControl({ detail, busy, onToggle }: { detail: EnquiryDetail; busy: boolean; onToggle: () => void }) {
  const closed = detail.status === "closed";
  const blocked = !closed && detail.status === "awaiting_approval";
  return (
    <div style={{ marginTop: 10 }}>
      <button className="btn sm" disabled={busy || blocked} onClick={onToggle}>{busy ? "Working…" : closed ? "Reopen enquiry" : "Close enquiry"}</button>
      {blocked && <span className="muted" style={{ fontSize: 12, marginLeft: 10 }}>Not while a reply is waiting in Approvals.</span>}
    </div>
  );
}

/* ---------- the reply ---------- */
function ReplyPanel(p: {
  detail: EnquiryDetail; canWrite: boolean; actions: ReturnType<typeof replyActions>; offer: ReturnType<typeof draftOffer>; reply: EnquiryMessage | null;
  busy: string | null; draftNote: string | null; onDraft: (mode: "ai" | "template") => void; onSave: (body: string) => Promise<{ ok: boolean }>; onSubmit: () => void; onMarkSent: () => void;
}) {
  const { reply, actions, canWrite, offer, busy } = p;
  return (
    <DashboardCard>
      <SectionHeader title="Reply" />
      {!reply && <p className="muted" style={{ margin: "0 0 10px", fontSize: 13 }}>No reply yet.</p>}
      {reply && <ReplyBody key={`${reply.id}:${reply.body}`} reply={reply} editable={canWrite && actions.edit} canSubmit={canWrite && actions.submit} busy={busy} onSave={p.onSave} onSubmit={p.onSubmit} />}
      {actions.inApprovals && <p style={{ margin: "8px 0 0", fontSize: 13 }}>This reply is waiting for an approver. <Link className="link" href="/approvals">Open Approvals</Link>. Nothing is sent to the customer.</p>}
      {reply?.status === "approved" && (
        <div style={{ marginTop: 10 }}>
          <p style={{ margin: "0 0 8px", fontSize: 13 }}>An approver approved this wording. The app does not send messages: send it yourself, then record that you did.</p>
          {canWrite && actions.markSent && <button className="btn" disabled={busy === "sent"} onClick={p.onMarkSent}>{busy === "sent" ? "Saving…" : "I sent this reply outside the app"}</button>}
        </div>
      )}
      {reply?.status === "auto_replied" && <p style={{ margin: "8px 0 0", fontSize: 13 }}>Answered automatically by the routine-reply policy ({reply.autoBasis === "faq" ? "approved FAQ" : "catalogue"}). {reply.delivery === "simulated" ? "Simulated: this was not sent through Instagram." : "Delivered through Instagram."} No approval was needed.</p>}
      {reply?.status === "sent_manually" && <p style={{ margin: "8px 0 0", fontSize: 13 }}>A person recorded that they sent this reply outside the app.</p>}
      {reply?.status === "rejected" && <p style={{ margin: "8px 0 0", fontSize: 13, color: "var(--danger)" }}>An approver rejected this reply. Edit it, or draft a new one.</p>}
      {canWrite && offer !== "none" && (
        <div style={{ marginTop: 12 }}>
          <div className="row wrap" style={{ gap: 8 }}>
            <button className="btn primary" disabled={busy === "draft-ai" || busy === "draft"} onClick={() => p.onDraft("ai")}>{busy === "draft-ai" ? "Writing with AI…" : offer === "regenerate" ? "Regenerate with AI" : "Generate AI reply"}</button>
            <button className="btn" disabled={busy === "draft-ai" || busy === "draft"} onClick={() => p.onDraft("template")}>{busy === "draft" ? "Drafting…" : "Use the template instead"}</button>
          </div>
          <p className="muted" style={{ fontSize: 12, margin: "6px 0 0" }}>{offer === "regenerate" ? "The current draft is replaced. " : ""}A draft is only a suggestion: it is never sent. It is written only from your approved products and FAQs, and it cannot contain prices, discounts or claims. If the AI is unavailable, the template still works.</p>
        </div>
      )}
      {p.draftNote && <p className="muted" style={{ fontSize: 12.5, margin: "8px 0 0" }}>{p.draftNote}</p>}
    </DashboardCard>
  );
}

/** The reply text. An edit must be SAVED before it can be sent to Approvals, so the text an approver sees is always the text that was saved and reviewed here. */
function ReplyBody({ reply, editable, canSubmit, busy, onSave, onSubmit }: { reply: EnquiryMessage; editable: boolean; canSubmit: boolean; busy: string | null; onSave: (b: string) => Promise<{ ok: boolean }>; onSubmit: () => void }) {
  const [text, setText] = useState(reply.body);
  const changed = text.trim() !== reply.body.trim();
  return (
    <div>
      <div className="row wrap" style={{ gap: 8, marginBottom: 8 }}>
        <span className="badge plain" data-testid="reply-status">{MESSAGE_STATUS_LABELS[reply.status]}</span>
        <span className="muted" style={{ fontSize: 12 }}>{AUTHOR[reply.generatedBy]}{reply.model ? ` · ${reply.model}` : ""}</span>
      </div>
      {editable ? (
        <>
          <div className="field"><label htmlFor="reply-text">Reply wording</label><textarea id="reply-text" rows={7} maxLength={6000} value={text} onChange={(e) => setText(e.target.value)} /></div>
          <div className="row wrap" style={{ gap: 8 }}>
            <button className="btn" disabled={!changed || !text.trim() || busy === "edit"} onClick={() => onSave(text)}>{busy === "edit" ? "Saving…" : "Save wording"}</button>
            {canSubmit && <button className="btn primary" disabled={changed || busy === "submit"} onClick={onSubmit}>{busy === "submit" ? "Sending…" : "Send to Approvals"}</button>}
          </div>
          {changed && canSubmit && <p className="muted" style={{ fontSize: 12, margin: "6px 0 0" }}>Save your changes first. What goes to Approvals is the saved wording.</p>}
          {reply.status === "rejected" && <p className="muted" style={{ fontSize: 12, margin: "6px 0 0" }}>Saving an edit turns a rejected reply back into a draft.</p>}
        </>
      ) : <div className="bubble out" style={{ maxWidth: "100%", whiteSpace: "pre-wrap" }}>{reply.body}</div>}
    </div>
  );
}

/* ---------- the agent's reading of the enquiry ---------- */
/** What the AI agent concluded about the current reply: the intent, whether a person must handle it and why, what the approved data does not cover, and what it relied on.
 *  Anything not listed under "Based on" is NOT supported by approved business data. */
export function AiAnalysisPanel({ analysis, replyId }: { analysis: AiAnalysis | null; replyId: string | null }) {
  if (!analysis || !replyId || analysis.messageId !== replyId) return null;
  const products = analysis.grounding.filter((g) => g.kind === "product").length, faqs = analysis.grounding.filter((g) => g.kind === "faq").length;
  return (
    <DashboardCard>
      <SectionHeader title="Agent's reading" />
      <p style={{ margin: "0 0 8px", fontSize: 13.5 }} data-testid="ai-intent"><b style={{ fontWeight: 500 }}>Customer intent:</b> {INTENT_LABELS[analysis.intent]}</p>
      <p role={analysis.escalate ? "alert" : "status"} data-testid="ai-escalation" style={{ margin: "0 0 8px", fontSize: 13.5, color: analysis.escalate ? "var(--danger)" : undefined }}>
        <b style={{ fontWeight: 500 }}>Needs a person: {analysis.escalate ? "Yes" : "No"}.</b>{analysis.escalate && analysis.escalationReason ? ` ${analysis.escalationReason}.` : ""}
        {analysis.escalate && " Treat the draft as a starting point only."}
      </p>
      <p style={{ margin: "0 0 8px", fontSize: 13.5 }} data-testid="ai-grounding">
        <b style={{ fontWeight: 500 }}>Based on:</b> {analysis.grounding.length === 0 ? "no approved product or FAQ (nothing in this reply is backed by approved data)" : `${products} approved product${products === 1 ? "" : "s"} and ${faqs} approved FAQ${faqs === 1 ? "" : "s"}`}
      </p>
      {analysis.missingInformation.length > 0 && <div style={{ margin: "0 0 8px", fontSize: 13.5 }} data-testid="ai-missing"><b style={{ fontWeight: 500 }}>Missing information:</b><ul style={{ margin: "4px 0 0 18px", padding: 0 }}>{analysis.missingInformation.map((m) => <li key={m}>{m}</li>)}</ul></div>}
      {analysis.ownerConfirmation.length > 0 && <div style={{ margin: "0 0 8px", fontSize: 13.5 }} data-testid="ai-confirm"><b style={{ fontWeight: 500 }}>Confirm before sending:</b><ul style={{ margin: "4px 0 0 18px", padding: 0 }}>{analysis.ownerConfirmation.map((m) => <li key={m}>{m}</li>)}</ul></div>}
      <p className="muted" style={{ margin: 0, fontSize: 12 }}>{analysis.generator === "ai" ? `Written by AI${analysis.model ? ` (${analysis.model})` : ""}` : "Handled by the rules: no AI was used"} · {whenText(analysis.createdAt)}. If you edit the wording, check it again yourself.</p>
    </DashboardCard>
  );
}

/* ---------- catalogue recommendations ---------- */
export function RecommendationsPanel({ recs, busy, canDraft, onShow, onDraftWith }: { recs: { context: EnquiryContext; recommendations: ProductRecommendation[]; notes: string[] } | null; busy: boolean; canDraft: boolean; onShow: () => void; onDraftWith: (productId: string) => void }) {
  return (
    <DashboardCard>
      <SectionHeader title="Matching products" />
      <p className="muted" style={{ fontSize: 12.5, margin: "0 0 10px" }}>Matched from your own catalogue by name, category and description. Nothing is invented; missing details are listed.</p>
      <button className="btn" disabled={busy} onClick={onShow}>{busy ? "Looking…" : recs ? "Refresh matches" : "Show matching products"}</button>
      {recs?.context.needsHuman && (
        <p role="note" style={{ margin: "10px 0 0", fontSize: 13, color: "var(--danger)" }}>A person must handle this one{recs.context.humanReason ? `: ${recs.context.humanReason}` : ""}. The draft is a holding reply and no AI is used.</p>
      )}
      {recs && recs.recommendations.length === 0 && <EmptyState title="No matching products" hint="Nothing in the catalogue matched this enquiry. Check the catalogue or answer without a product." />}
      {recs && recs.recommendations.length > 0 && (
        <div className="list" style={{ marginTop: 8 }}>
          {recs.recommendations.map((r) => (
            <div key={r.productId} className="list-item" style={{ alignItems: "flex-start" }}>
              <div className="body">
                <div className="title"><Link className="link" href={`/products/${r.productId}`}>{r.name}</Link> <span className="muted" style={{ fontWeight: 400 }}>· {r.category}</span></div>
                <div className="sub" style={{ whiteSpace: "normal" }}>Why: {r.reasons.join("; ") || "matched the enquiry"}</div>
                {r.catalogueGaps.length > 0 && <div className="sub" style={{ whiteSpace: "normal" }}>Missing on the record: {r.catalogueGaps.join(", ")}</div>}
              </div>
              {canDraft && <div className="meta"><button className="btn sm" onClick={() => onDraftWith(r.productId)}>Draft about this</button></div>}
            </div>
          ))}
        </div>
      )}
      {recs?.notes.map((n) => <p key={n} className="muted" style={{ fontSize: 12.5, margin: "8px 0 0" }}>{n}</p>)}
    </DashboardCard>
  );
}

/* ---------- follow-ups ---------- */
function FollowUpPanel({ detail, canWrite, busy, onCreate, onComplete, onPatch }: {
  detail: EnquiryDetail; canWrite: boolean; busy: string | null;
  onCreate: (b: { dueDate: string; reason: string; priority: string }) => Promise<{ ok: boolean }>;
  onComplete: (f: EnquiryFollowUp) => void; onPatch: (f: EnquiryFollowUp, b: Record<string, unknown>, ok: string) => void;
}) {
  const open = openFollowUp(detail.followUps);
  return (
    <DashboardCard>
      <SectionHeader title="Follow-ups" />
      <p className="muted" style={{ fontSize: 12.5, margin: "0 0 10px" }}>A follow-up is a to-do for you. Nothing is scheduled or sent outside the app. Only one can be open at a time.</p>
      {detail.followUps.length === 0 ? <p className="muted" style={{ margin: "0 0 10px", fontSize: 13 }}>No follow-ups yet.</p> : (
        <div className="list">
          {detail.followUps.map((f) => (
            <div key={f.id} className="list-item" style={{ alignItems: "flex-start", opacity: f.status === "done" ? 0.65 : 1 }}>
              <div className="body">
                <div className="title" style={f.status === "done" ? { textDecoration: "line-through" } : undefined}>{f.title}</div>
                <div className="sub">{followUpLabel(f)} · due {dayText(f.dueAt)} · {f.priority} priority</div>
                {canWrite && f.status === "open" && (
                  <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>
                    <button className="btn sm" disabled={busy === `fu-${f.id}`} onClick={() => onComplete(f)}>Mark done</button>
                    <PostponeControl busy={busy === `fu-${f.id}`} onPostpone={(d) => onPatch(f, { status: "postponed", dueDate: d }, "Follow-up postponed.")} />
                  </div>
                )}
                {canWrite && f.status !== "open" && !open && (
                  <div style={{ marginTop: 8 }}><button className="btn sm" disabled={busy === `fu-${f.id}`} onClick={() => onPatch(f, { status: "open" }, "Follow-up reopened.")}>Reopen</button></div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {canWrite && !open && <NewFollowUp busy={busy === "fu-new"} onCreate={onCreate} />}
      {canWrite && open && <p className="muted" style={{ fontSize: 12, margin: "10px 0 0" }}>Finish or postpone the open follow-up before adding another.</p>}
    </DashboardCard>
  );
}

function PostponeControl({ busy, onPostpone }: { busy: boolean; onPostpone: (date: string) => void }) {
  const [d, setD] = useState("");
  return (
    <span className="row" style={{ gap: 6 }}>
      <input aria-label="Postpone until" type="date" min={todayIso()} value={d} onChange={(e) => setD(e.target.value)} style={{ padding: "4px 8px" }} />
      <button className="btn sm ghost" disabled={busy || !d} onClick={() => onPostpone(d)}>Postpone</button>
    </span>
  );
}

function NewFollowUp({ busy, onCreate }: { busy: boolean; onCreate: (b: { dueDate: string; reason: string; priority: string }) => Promise<{ ok: boolean }> }) {
  const [dueDate, setDue] = useState("");
  const [reason, setReason] = useState("");
  const [priority, setPriority] = useState("medium");
  const [problem, setProblem] = useState<string | null>(null);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!dueDate) { setProblem("Choose a follow-up date."); return; }
    if (!reason.trim()) { setProblem("Say what to follow up on."); return; }
    setProblem(null);
    if ((await onCreate({ dueDate, reason: reason.trim(), priority })).ok) { setDue(""); setReason(""); }
  }
  return (
    <form onSubmit={submit} style={{ marginTop: 10 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: "0 16px" }}>
        <div className="field"><label htmlFor="fu-date">Follow up on</label><input id="fu-date" type="date" min={todayIso()} value={dueDate} onChange={(e) => setDue(e.target.value)} /></div>
        <div className="field"><label htmlFor="fu-reason">What for</label><input id="fu-reason" value={reason} maxLength={140} onChange={(e) => setReason(e.target.value)} placeholder="e.g. check if she chose a design" /></div>
        <div className="field"><label htmlFor="fu-priority">Priority</label>
          <select id="fu-priority" value={priority} onChange={(e) => setPriority(e.target.value)}><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option></select></div>
      </div>
      <button type="submit" className="btn" disabled={busy}>{busy ? "Saving…" : "Add follow-up"}</button>
      {problem && <p role="alert" style={{ margin: "8px 0 0", fontSize: 13, color: "var(--danger)" }}>{problem}</p>}
    </form>
  );
}
