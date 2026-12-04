"use client";

/** The owner's approved FAQs for the B2C agent. An FAQ starts as a draft and the agent never uses a draft; an owner, admin or approver approves it. The agent
 *  uses only approved FAQs, and an answer that states a price, offer, material or other claim is refused. Nothing here sends a message. */
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { Faq } from "@/types/enquiry";
import { failureSentence } from "@/lib/b2c-ui";
import { DashboardCard, EmptyState, SectionHeader } from "./ui";
import { api } from "./lead-panels";

type Notice = { kind: "ok" | "error"; text: string } | null;
const TONE: Record<Faq["status"], string> = { draft: "champagne", approved: "sage", archived: "" };
const LABEL: Record<Faq["status"], string> = { draft: "Draft (not used)", approved: "Approved (used by the agent)", archived: "Archived (not used)" };

export function FaqManager({ faqs, canWrite, canApprove }: { faqs: Faq[]; canWrite: boolean; canApprove: boolean }) {
  const router = useRouter();
  const [v, setV] = useState({ topic: "", keywords: "", answer: "" });
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [edit, setEdit] = useState({ topic: "", keywords: "", answer: "" });

  async function call(key: string, url: string, method: "POST" | "PATCH", body: unknown, ok: string): Promise<boolean> {
    setBusy(key); setNotice(null);
    const r = await api<{ error?: string; issues?: string[] }>(url, method, body);
    setBusy(null);
    if (!r.ok) { setNotice({ kind: "error", text: failureSentence(r) }); return false; }
    setNotice({ kind: "ok", text: ok }); router.refresh(); return true;
  }
  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (await call("new", "/api/b2c/faqs", "POST", { topic: v.topic, answer: v.answer, keywords: v.keywords }, "FAQ saved as a draft. Approve it to let the agent use it.")) setV({ topic: "", keywords: "", answer: "" });
  }
  const patch = (f: Faq, body: Record<string, unknown>, ok: string) => call(f.id, `/api/b2c/faqs/${f.id}`, "PATCH", body, ok);
  async function save(f: Faq) { if (await patch(f, { topic: edit.topic, keywords: edit.keywords, answer: edit.answer }, f.status === "approved" ? "Saved. It stays approved." : "Saved.")) setEditing(null); }

  return (
    <div className="stack">
      <DashboardCard tint>
        <p style={{ margin: 0, fontWeight: 500 }}>The agent answers only from approved products and approved FAQs.</p>
        <p className="muted" style={{ margin: "6px 0 0", fontSize: 13 }}>
          Write each answer yourself. Do not state a price, discount, offer, delivery time, stock level, material, anti-tarnish, waterproof or skin-safety claim here: the system refuses those until the client approves such claims. A draft FAQ is never used.
          {!canApprove && " Your role can draft FAQs; an owner, admin or approver approves them."}
        </p>
      </DashboardCard>

      {canWrite && (
        <DashboardCard>
          <SectionHeader title="Add an FAQ" />
          <form onSubmit={add}>
            <div className="field"><label htmlFor="faq-topic">Topic</label><input id="faq-topic" value={v.topic} maxLength={120} required onChange={(e) => setV({ ...v, topic: e.target.value })} placeholder="For example: Gifting" /></div>
            <div className="field"><label htmlFor="faq-kw">Words a customer might use (comma separated)</label><input id="faq-kw" value={v.keywords} onChange={(e) => setV({ ...v, keywords: e.target.value })} placeholder="gift, gifting, box" /></div>
            <div className="field"><label htmlFor="faq-answer">Approved answer</label><textarea id="faq-answer" rows={4} maxLength={1000} required value={v.answer} onChange={(e) => setV({ ...v, answer: e.target.value })} /></div>
            <button type="submit" className="btn primary" disabled={busy === "new"}>{busy === "new" ? "Saving…" : "Save as draft"}</button>
          </form>
        </DashboardCard>
      )}
      <div aria-live="polite">{notice && <p role={notice.kind === "error" ? "alert" : "status"} style={{ margin: 0, fontSize: 13, color: notice.kind === "error" ? "var(--danger)" : "var(--sage)" }}>{notice.text}</p>}</div>

      <DashboardCard>
        <SectionHeader title={`FAQs (${faqs.length})`} />
        {faqs.length === 0 ? <EmptyState title="No FAQs yet" hint="Until you add and approve some, the agent answers only from your approved products and hands everything else to you." /> : (
          <div className="list">
            {faqs.map((f) => (
              <div key={f.id} className="list-item" style={{ alignItems: "flex-start", flexWrap: "wrap" }}>
                <div className="body" style={{ minWidth: 220 }}>
                  <div className="title">{f.topic} <span className={`badge ${TONE[f.status]}`}>{LABEL[f.status]}</span></div>
                  {editing === f.id ? (
                    <div style={{ marginTop: 8 }}>
                      <div className="field"><label htmlFor={`e-t-${f.id}`}>Topic</label><input id={`e-t-${f.id}`} value={edit.topic} maxLength={120} onChange={(e) => setEdit({ ...edit, topic: e.target.value })} /></div>
                      <div className="field"><label htmlFor={`e-k-${f.id}`}>Keywords</label><input id={`e-k-${f.id}`} value={edit.keywords} onChange={(e) => setEdit({ ...edit, keywords: e.target.value })} /></div>
                      <div className="field"><label htmlFor={`e-a-${f.id}`}>Answer</label><textarea id={`e-a-${f.id}`} rows={4} maxLength={1000} value={edit.answer} onChange={(e) => setEdit({ ...edit, answer: e.target.value })} /></div>
                      {f.status === "approved" && !canApprove && <p className="muted" style={{ fontSize: 12 }}>Only an owner, admin or approver can change an approved FAQ.</p>}
                      <div className="row wrap" style={{ gap: 8 }}><button className="btn primary sm" disabled={busy === f.id} onClick={() => save(f)}>Save</button><button className="btn sm" onClick={() => setEditing(null)}>Cancel</button></div>
                    </div>
                  ) : (
                    <>
                      <div className="sub" style={{ whiteSpace: "pre-wrap" }}>{f.answer}</div>
                      {f.keywords.length > 0 && <div className="sub">Keywords: {f.keywords.join(", ")}</div>}
                    </>
                  )}
                </div>
                {canWrite && editing !== f.id && (
                  <div className="meta row wrap" style={{ gap: 8 }}>
                    <button className="btn sm" onClick={() => { setEditing(f.id); setEdit({ topic: f.topic, keywords: f.keywords.join(", "), answer: f.answer }); }}>Edit</button>
                    {f.status !== "approved" && canApprove && <button className="btn primary sm" disabled={busy === f.id} onClick={() => patch(f, { status: "approved" }, "FAQ approved. The agent may now use it.")}>Approve</button>}
                    {f.status === "approved" && <button className="btn sm" disabled={busy === f.id} onClick={() => patch(f, { status: "draft" }, "Moved back to draft. The agent no longer uses it.")}>Withdraw approval</button>}
                    {f.status !== "archived" && <button className="btn sm" disabled={busy === f.id} onClick={() => patch(f, { status: "archived" }, "Archived.")}>Archive</button>}
                    {f.status === "archived" && <button className="btn sm" disabled={busy === f.id} onClick={() => patch(f, { status: "draft" }, "Restored as a draft.")}>Restore as draft</button>}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </DashboardCard>
    </div>
  );
}
