"use client";

/** Won lead -> customer / order handoff (B-7) on the lead detail page. It records which EXISTING customer and order this won lead belongs to, or adds a customer / order
 *  from details the person types in. The server (one database transaction) decides and re-validates everything: it refuses a duplicate customer, keeps the lead Won, and
 *  never invents an amount, product or payment state. Nothing here sends a message to anyone. Nothing is shown as saved until the server says so. */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { customerDraft, originText, pendingText, reasonText, STATUS_LABEL, type CandidateCustomer, type HandoffRecord } from "@/lib/b2b-handoff";
import type { HandoffView } from "@/services/b2b-handoff";
import { DashboardCard, LoadingSkeleton, SectionHeader } from "./ui";
import { ErrorState } from "./states";

type Load = { state: "loading" } | { state: "ok"; view: HandoffView } | { state: "unavailable"; message: string } | { state: "error"; message: string };
type Notice = { kind: "ok" | "error"; text: string } | null;

async function call<T>(url: string, method = "GET", body?: unknown): Promise<{ ok: boolean; status: number; data: T & { error?: string; matches?: string[] } }> {
  try {
    const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
    return { ok: res.ok, status: res.status, data: (await res.json().catch(() => ({}))) as never };
  } catch { return { ok: false, status: 0, data: { error: "Could not reach the server. Please try again." } as never }; }
}
/** The sentence for a failed call: the server's own explanation when it gave one. */
const failureText = (r: { status: number; data: { error?: string } }): string =>
  r.status === 403 ? "You do not have permission to do this." : r.status === 401 ? "Please sign in again." : r.status === 404 ? "That record was not found." : r.data.error ?? "Something went wrong. Please try again.";
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-IN", { dateStyle: "medium" }) : "—");
const money = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

export function HandoffPanel({ leadId, canWrite, canCorrect = false }: { leadId: string; canWrite: boolean; canCorrect?: boolean }) {
  const router = useRouter();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    call<HandoffView>(`/api/b2b/leads/${leadId}/handoff`).then((r) => {
      if (!live) return;
      if (r.ok) setLoad({ state: "ok", view: r.data as HandoffView });
      else if (r.status === 503) setLoad({ state: "unavailable", message: r.data.error ?? "The handoff is not set up yet." });
      else setLoad({ state: "error", message: failureText(r) });
    });
    return () => { live = false; };
  }, [leadId, tick]);

  return (
    <DashboardCard>
      <SectionHeader title="Customer and order handoff" />
      {load.state === "loading" && <LoadingSkeleton rows={2} height={44} />}
      {load.state === "error" && <ErrorState title="Could not load the handoff" hint={load.message} />}
      {load.state === "unavailable" && <p className="muted" style={{ margin: 0 }}>{load.message} Nothing is wrong with this lead; it stays Won.</p>}
      {load.state === "ok" && <HandoffBody view={load.view} canWrite={canWrite} canCorrect={canCorrect} onDone={() => { setTick((t) => t + 1); router.refresh(); }} leadId={leadId} />}
    </DashboardCard>
  );
}

function Summary({ view }: { view: HandoffView }) {
  const h = view.handoff as HandoffRecord;
  return (
    <>
      <p style={{ margin: "0 0 10px" }}>
        <span className={`badge ${h.status === "completed" ? "sage" : "champagne"}`} data-testid="handoff-status">{STATUS_LABEL[h.status]}</span>{" "}
        <span className="muted" style={{ fontSize: 12.5 }}>{h.status === "completed" ? `Completed ${day(h.completed_at)}` : `Started ${day(h.created_at)}`}</span>
      </p>
      <dl className="kv">
        <dt>Customer</dt>
        <dd>{view.linkedCustomer ? <><Link className="link" href={`/customers/${view.linkedCustomer.id}`}>{view.linkedCustomer.name}</Link> <span className="muted">· {originText(h.customer_origin, "customer")}</span></> : <span className="muted">Not linked yet</span>}</dd>
        <dt>Order</dt>
        <dd>{view.linkedOrder ? <>{money(view.linkedOrder.total)} · {view.linkedOrder.status} · {day(view.linkedOrder.orderedAt)} <span className="muted">· {originText(h.order_origin, "order")}</span></> : h.order_origin === "none" ? <span className="muted">No order recorded</span> : <span className="muted">Not linked yet</span>}</dd>
        <dt>Handoff date</dt><dd>{day(h.created_at)}</dd>
      </dl>
      {h.status === "pending" && <p role="status" style={{ margin: "10px 0 0", fontSize: 13 }}>{pendingText(h.pending_reason)}</p>}
    </>
  );
}

export function HandoffBody({ view, canWrite, canCorrect = false, onDone, leadId }: { view: HandoffView; canWrite: boolean; canCorrect?: boolean; onDone: () => void; leadId: string }) {
  const done = view.handoff?.status === "completed";
  return (
    <>
      <p className="muted" style={{ margin: "0 0 12px", fontSize: 12.5 }}>
        This lead is Won. A Won lead is not a paid or delivered order: this links it to your existing customer and order records. Nothing is sent to anyone, and no amount is filled in for you.
      </p>
      {view.handoff && <Summary view={view} />}
      {!view.handoff && <p style={{ margin: "0 0 12px" }}><span className="badge plain" data-testid="handoff-status">Not handed off yet</span></p>}
      {!done && canWrite && <HandoffForm view={view} leadId={leadId} onDone={onDone} />}
      {!done && !canWrite && <p className="muted" style={{ margin: "10px 0 0", fontSize: 13 }}>Your role can view the handoff but not record it.</p>}
      {view.handoff && canCorrect && <CorrectForm leadId={leadId} onDone={onDone} />}
      {view.corrections.length > 0 && (
        <div style={{ marginTop: 14 }} data-testid="handoff-corrections">
          <h3 className="eyebrow">Earlier handoffs, corrected</h3>
          {view.corrections.map((c) => <p key={c.id} className="muted" style={{ margin: "4px 0", fontSize: 12.5 }}>Corrected {day(c.voided_at)}: {c.void_reason}. The record is kept.</p>)}
        </div>
      )}
    </>
  );
}

function HandoffForm({ view, leadId, onDone }: { view: HandoffView; leadId: string; onDone: () => void }) {
  const h = view.handoff;
  const hasCustomer = !!h?.customer_id;
  const draft = customerDraft(view.retailer);
  const firstMatch = view.customers[0]?.id ?? "";
  const [cMode, setCMode] = useState<"later" | "link" | "create">(hasCustomer ? "later" : view.customers.length ? "link" : "create");
  const [cId, setCId] = useState(firstMatch);
  const [c, setC] = useState({ name: draft.name, email: draft.email ?? "", phone: draft.phone ?? "", instagram: draft.instagram ?? "", city: draft.city ?? "" });
  const [oMode, setOMode] = useState<"later" | "none" | "link" | "create">("later");
  const [oId, setOId] = useState(view.orders[0]?.id ?? "");
  const [total, setTotal] = useState("");
  const [matches, setMatches] = useState<CandidateCustomer[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setNotice(null); setMatches(null);
    if (cMode === "create" && !hasCustomer && !c.name.trim()) { setNotice({ kind: "error", text: "A new customer needs a name." }); return; }
    if (oMode === "create" && total.trim() && !(Number(total) > 0)) { setNotice({ kind: "error", text: "The order total must be a number above zero, or left blank." }); return; }
    const body = {
      customer: hasCustomer || cMode === "later" ? null : cMode === "link" ? { mode: "link", id: cId } : { mode: "create", name: c.name.trim(), email: c.email.trim() || null, phone: c.phone.trim() || null, instagram: c.instagram.trim() || null, city: c.city.trim() || null },
      order: oMode === "later" ? null : oMode === "none" ? { mode: "none" } : oMode === "link" ? { mode: "link", id: oId } : { mode: "create", ...(total.trim() ? { total: Number(total) } : {}) },
    };
    setBusy(true);
    const r = await call<{ handoff?: HandoffRecord }>(`/api/b2b/leads/${leadId}/handoff`, "POST", body);
    setBusy(false);
    if (!r.ok) {
      if (r.status === 409 && r.data.matches?.length) {
        setMatches(view.customers.filter((x) => r.data.matches?.includes(x.id)));
        setNotice({ kind: "error", text: `${r.data.error ?? "A matching customer already exists."} Nothing was created. Link it instead.` });
        const first = r.data.matches[0]; if (first) { setCId(first); setCMode("link"); }
      } else setNotice({ kind: "error", text: failureText(r) });
      return;
    }
    onDone();
  }
  const input = (k: keyof typeof c, label: string, type = "text") => (
    <div className="field"><label htmlFor={`h-${k}`}>{label}</label><input id={`h-${k}`} type={type} value={c[k]} maxLength={k === "name" ? 200 : 254} onChange={(e) => setC({ ...c, [k]: e.target.value })} /></div>
  );

  return (
    <form onSubmit={submit} style={{ marginTop: 14 }}>
      {!hasCustomer && (
        <fieldset style={{ border: 0, padding: 0, margin: "0 0 14px" }}>
          <legend style={{ fontWeight: 600, marginBottom: 6 }}>1. Customer</legend>
          {view.customers.length > 0 && <p className="muted" style={{ fontSize: 12.5, margin: "0 0 8px" }}>These existing customers match this retailer. Check before linking: a match is a suggestion, not proof.</p>}
          {view.customers.length > 0 && <label style={{ display: "block", marginBottom: 6 }}><input type="radio" name="c" checked={cMode === "link"} onChange={() => setCMode("link")} /> Link an existing customer</label>}
          {cMode === "link" && view.customers.length > 0 && (
            <div className="field" style={{ marginLeft: 22 }}>
              <label htmlFor="h-customer">Existing customer</label>
              <select id="h-customer" value={cId} onChange={(e) => setCId(e.target.value)}>
                {view.customers.map((x) => <option key={x.id} value={x.id}>{x.name}{x.email ? ` · ${x.email}` : x.phone ? ` · ${x.phone}` : ""} ({x.reasons.map((k) => reasonText[k] ?? k).join(", ")})</option>)}
              </select>
            </div>
          )}
          <label style={{ display: "block", marginBottom: 6 }}><input type="radio" name="c" checked={cMode === "create"} onChange={() => setCMode("create")} /> Add a new customer from this retailer</label>
          {cMode === "create" && (
            <div style={{ marginLeft: 22, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "0 16px" }}>
              {input("name", "Name")}{input("email", "Email", "email")}{input("phone", "Phone")}{input("instagram", "Instagram")}{input("city", "City")}
              <p className="muted" style={{ fontSize: 12, gridColumn: "1 / -1", margin: "0 0 8px" }}>Filled in from the retailer. Check and edit before saving. If an existing customer matches, nothing is created.</p>
            </div>
          )}
          <label style={{ display: "block" }}><input type="radio" name="c" checked={cMode === "later"} onChange={() => setCMode("later")} /> Decide later (the handoff stays pending)</label>
        </fieldset>
      )}
      {matches && matches.length > 0 && <p role="alert" style={{ color: "var(--danger)", fontSize: 13 }}>Matching: {matches.map((m) => m.name).join(", ")}</p>}
      <fieldset style={{ border: 0, padding: 0, margin: "0 0 14px" }} disabled={!hasCustomer && cMode === "later"}>
        <legend style={{ fontWeight: 600, marginBottom: 6 }}>2. Order</legend>
        <label style={{ display: "block", marginBottom: 6 }}><input type="radio" name="o" checked={oMode === "none"} onChange={() => setOMode("none")} /> No order yet (finish the handoff without one)</label>
        {view.orders.length > 0 && <label style={{ display: "block", marginBottom: 6 }}><input type="radio" name="o" checked={oMode === "link"} onChange={() => setOMode("link")} /> Link an existing order for this retailer</label>}
        {oMode === "link" && view.orders.length > 0 && (
          <div className="field" style={{ marginLeft: 22 }}>
            <label htmlFor="h-order">Existing order</label>
            <select id="h-order" value={oId} onChange={(e) => setOId(e.target.value)}>{view.orders.map((o) => <option key={o.id} value={o.id}>{money(o.total)} · {o.status} · {day(o.ordered_at)}</option>)}</select>
          </div>
        )}
        <label style={{ display: "block", marginBottom: 6 }}><input type="radio" name="o" checked={oMode === "create"} onChange={() => setOMode("create")} /> Add a new order</label>
        {oMode === "create" && (
          <div className="field" style={{ marginLeft: 22 }}>
            <label htmlFor="h-total">Agreed order total (₹)</label>
            <input id="h-total" inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value)} placeholder="e.g. 45000" />
            <span className="muted" style={{ fontSize: 12 }}>Enter only what was agreed. Left blank, no order is created and the handoff stays pending. The order is recorded as a new B2B order: not paid, not shipped.</span>
          </div>
        )}
        <label style={{ display: "block" }}><input type="radio" name="o" checked={oMode === "later"} onChange={() => setOMode("later")} /> Decide later (the handoff stays pending)</label>
      </fieldset>
      <button type="submit" className="btn primary" disabled={busy}>{busy ? "Saving…" : h ? "Update handoff" : "Record handoff"}</button>
      <div aria-live="polite">{notice && <p role={notice.kind === "error" ? "alert" : "status"} style={{ margin: "8px 0 0", fontSize: 13, color: notice.kind === "error" ? "var(--danger)" : "var(--sage)" }}>{notice.text}</p>}</div>
    </form>
  );
}

/** Owner/admin only. A correction retires the handoff record (kept, marked, with the reason) so the lead can be handed off again; it deletes nothing and does not touch the customer, the order or the lead's stage. */
function CorrectForm({ leadId, onDone }: { leadId: string; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!reason.trim()) { setNotice({ kind: "error", text: "Write why this handoff is wrong." }); return; }
    if (!confirm) { setNotice({ kind: "error", text: "Tick the box to confirm." }); return; }
    setBusy(true); setNotice(null);
    const r = await call(`/api/b2b/leads/${leadId}/handoff/correct`, "POST", { reason: reason.trim() });
    setBusy(false);
    if (!r.ok) { setNotice({ kind: "error", text: failureText(r) }); return; }
    onDone();
  }
  return (
    <details style={{ marginTop: 14 }}>
      <summary>Correct this handoff (owner or admin)</summary>
      <form onSubmit={submit} style={{ marginTop: 10 }}>
        <p className="muted" style={{ fontSize: 12.5, margin: "0 0 8px" }}>
          This marks the handoff as corrected so the lead can be handed off again. The record is kept with your name, the date and your reason. The customer, the order and the lead&apos;s stage are not changed: fix those with the normal customer and order screens.
        </p>
        <div className="field"><label htmlFor="h-reason">Reason (required)</label><input id="h-reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} /></div>
        <label style={{ display: "block", marginBottom: 8 }}><input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} /> I understand this retires the current handoff record</label>
        <button type="submit" className="btn" disabled={busy}>{busy ? "Saving…" : "Correct handoff"}</button>
        <div aria-live="polite">{notice && <p role="alert" style={{ margin: "8px 0 0", fontSize: 13, color: "var(--danger)" }}>{notice.text}</p>}</div>
      </form>
    </details>
  );
}
