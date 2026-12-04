"use client";
import Link from "next/link";
import { useState } from "react";
import { DashboardCard, SectionHeader } from "@/components/ui";
import { INDEPENDENT_SOURCE_LABELS } from "@/lib/discovery-ui";
import type { CandidateView } from "@/lib/prospecting/local-discovery";
import { REJECT_REASONS, REJECT_REASON_LABELS, type PriorReview, type RejectReason } from "@/lib/prospect-review";

type Cand = CandidateView & { review: PriorReview | null };
type Search = { label: string; candidates: Cand[]; hiddenRejected: number; historyAvailable: boolean };
const PRESETS: [string, string][] = [["", "All categories"], ["jewellery", "Jewellery stores"], ["imitation", "Imitation jewellery stores"], ["cosmetics", "Cosmetics and beauty supply stores"], ["gift", "Gift shops"], ["novelty", "Novelty stores"], ["accessories", "Ladies' accessories stores"]];

/** Discovery for a live organisation. The provider is LOCAL TEST DATA, and the panel says so. Accepting a candidate needs a person to type contact details from an independent source. */
export function LiveDiscoveryPanel({ canWrite }: { canWrite: boolean }) {
  const [city, setCity] = useState("");
  const [preset, setPreset] = useState("");
  const [pin, setPin] = useState("");
  const [state, setState] = useState<"idle" | "loading" | "error" | "ok">("idle");
  const [error, setError] = useState("");
  const [res, setRes] = useState<Search | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [showRejected, setShowRejected] = useState(false);

  async function search(includeRejected = showRejected) {
    setState("loading"); setError(""); setOpen(null);
    try {
      const q = new URLSearchParams(); if (city) q.set("city", city); if (preset) q.set("preset", preset); if (pin.trim()) q.set("pin", pin.trim()); if (includeRejected) q.set("includeRejected", "1");
      const r = await fetch(`/api/b2b/discover/search?${q}`, { cache: "no-store" });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setError(j.error ?? "The search failed."); setState("error"); return; }
      setRes(j.data); setState("ok");
    } catch { setError("The search could not be reached. Check your connection and try again."); setState("error"); }
  }

  return (
    <DashboardCard>
      <SectionHeader title="Retailer discovery" extra={<span className="badge champagne plain">Local test data · not live Google</span>} />
      <p className="muted" style={{ fontSize: 12.5, marginTop: 0 }}>These shops are invented for testing. Live Google Places search is not connected. Fit scores come from visible rules. A person reviews every candidate, and only contact details you type from an independent source are saved.</p>
      <div className="filters" style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
        <label>City <select value={city} onChange={(e) => setCity(e.target.value)}><option value="">Bhopal and Indore</option><option>Bhopal</option><option>Indore</option></select></label>
        <label>Category <select value={preset} onChange={(e) => setPreset(e.target.value)}>{PRESETS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        <label>PIN code <input inputMode="numeric" maxLength={6} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))} placeholder="e.g. 452001" /></label>
        <button type="button" className="btn primary" disabled={state === "loading"} onClick={() => search()}>{state === "loading" ? "Searching…" : "Search"}</button>
      </div>
      <label style={{ fontSize: 12.5, display: "block", marginBottom: 8 }}><input type="checkbox" checked={showRejected} onChange={(e) => { setShowRejected(e.target.checked); if (state === "ok") search(e.target.checked); }} /> Show candidates I already rejected</label>
      {state === "error" && <p role="alert" className="notice error">{error}</p>}
      {state === "idle" && <p className="muted">Choose a city, category or PIN code and press Search.</p>}
      {state === "ok" && res && !res.historyAvailable && <p className="muted" style={{ fontSize: 12.5 }}>Review history is not set up yet, so rejections are not remembered.</p>}
      {state === "ok" && res && res.hiddenRejected > 0 && <p className="muted" style={{ fontSize: 12.5 }}>{res.hiddenRejected} previously rejected {res.hiddenRejected === 1 ? "candidate is" : "candidates are"} hidden.</p>}
      {state === "ok" && res && (res.candidates.length === 0
        ? <p className="muted">No candidates match. Try another category, or clear the PIN code.</p>
        : <div className="list">{res.candidates.map((c) => <Candidate key={c.placeId} c={c} canWrite={canWrite} open={open === c.placeId} toggle={() => setOpen(open === c.placeId ? null : c.placeId)} onAccepted={() => search()} />)}</div>)}
    </DashboardCard>
  );
}

function Candidate({ c, canWrite, open, toggle, onAccepted }: { c: Cand; canWrite: boolean; open: boolean; toggle: () => void; onAccepted: () => void }) {
  const [f, setF] = useState({ businessName: "", phone: "", email: "", website: "", address: "", category: "", sourceType: "direct_enquiry", sourceReference: "", attested: false });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; id?: string } | null>(null);
  const set = (k: string, v: string | boolean) => { setF((x) => ({ ...x, [k]: v })); setMsg(null); };
  async function accept() {
    setBusy(true); setMsg(null);
    try {
      const r = await fetch("/api/b2b/discover/accept", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ placeId: c.placeId, ...f }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) { setMsg({ ok: true, text: "Added to your leads.", id: j.data?.id }); onAccepted(); } else setMsg({ ok: false, text: j.error ?? "Could not add this lead." });
    } catch { setMsg({ ok: false, text: "Could not reach the server." }); } finally { setBusy(false); }
  }
  const [reason, setReason] = useState<RejectReason>("not_a_fit");
  const [note, setNote] = useState("");
  const [rejecting, setRejecting] = useState(false);
  async function review(decision: "rejected" | "deferred") {
    setBusy(true); setMsg(null);
    try {
      const r = await fetch("/api/b2b/discover/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ placeId: c.placeId, decision, reason: decision === "rejected" ? reason : null, note: note.trim() || null }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) { setMsg({ ok: true, text: decision === "rejected" ? "Rejected. It will be hidden from future searches." : "Set aside for later." }); setRejecting(false); onAccepted(); } else setMsg({ ok: false, text: j.error ?? "Could not record this decision." });
    } catch { setMsg({ ok: false, text: "Could not reach the server." }); } finally { setBusy(false); }
  }
  const prior = c.review && c.review.decision !== "accepted" ? c.review : null;
  const blocked = c.excluded ?? (c.rejectedBecause ? `Rejected: ${c.rejectedBecause}` : null);
  return (
    <div className="list-item" style={{ alignItems: "flex-start" }}>
      <div className="body">
        <div className="title">{c.name}</div>
        <div className="sub">{c.category.replace(/_/g, " ")} · {c.address}</div>
        <div className="sub">Phone: {c.phone ?? "not available"} · Website: {c.website ?? "not available"} · Google rating: {c.rating !== null ? `${c.rating} (${c.ratingCount ?? 0} reviews)` : "not available"}</div>
        {blocked && <div className="badge rose plain" style={{ marginTop: 4 }}>{blocked}</div>}
        {prior && <div className="badge champagne plain" style={{ marginTop: 4 }} role="status">{prior.decision === "rejected" ? `Rejected before${prior.reason ? `: ${REJECT_REASON_LABELS[prior.reason]}` : ""}` : "Set aside before"}{prior.note ? ` (${prior.note})` : ""} · reviewed {prior.reviewCount > 1 ? `${prior.reviewCount} times` : "once"}</div>}
        {c.duplicateOf && <div className="badge amber plain" style={{ marginTop: 4 }} role="status">Possible duplicate of an existing lead ({c.duplicateOf.rule.replace(/_/g, " ").toLowerCase()}). <Link href={`/retailers/${c.duplicateOf.id}`}>Open it</Link></div>}
        <details style={{ marginTop: 6, fontSize: 12.5 }}><summary style={{ cursor: "pointer" }}>Why this score ({c.score}/100, {c.band})</summary><ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>{c.reasons.map((r) => <li key={r}>{r}</li>)}</ul></details>
        {open && canWrite && c.acceptable && (
          <form onSubmit={(e) => { e.preventDefault(); accept(); }} style={{ marginTop: 10, display: "grid", gap: 6, maxWidth: 420 }} aria-label={`Accept ${c.name}`}>
            <p className="muted" style={{ fontSize: 12, margin: 0 }}>Type the details from your own source (a call, the shop&apos;s own page, a card). Nothing is copied from the search result.</p>
            <input required placeholder="Business name" value={f.businessName} onChange={(e) => set("businessName", e.target.value)} />
            <input placeholder="Phone" value={f.phone} onChange={(e) => set("phone", e.target.value)} />
            <input placeholder="Email" value={f.email} onChange={(e) => set("email", e.target.value)} />
            <input placeholder="Website" value={f.website} onChange={(e) => set("website", e.target.value)} />
            <input placeholder="Address" value={f.address} onChange={(e) => set("address", e.target.value)} />
            <input placeholder="Category (e.g. Imitation jewellery)" value={f.category} onChange={(e) => set("category", e.target.value)} />
            <select value={f.sourceType} onChange={(e) => set("sourceType", e.target.value)}>{Object.entries(INDEPENDENT_SOURCE_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
            <input required placeholder="Where it came from (link, or “spoke to owner on 2 Dec”)" value={f.sourceReference} onChange={(e) => set("sourceReference", e.target.value)} />
            <label style={{ fontSize: 12.5 }}><input type="checkbox" checked={f.attested} onChange={(e) => set("attested", e.target.checked)} /> I confirm these details did not come from Google Maps.</label>
            <button type="submit" className="btn primary" disabled={busy || !f.attested}>{busy ? "Saving…" : "Accept and add to leads"}</button>
          </form>
        )}
        {rejecting && canWrite && (
          <div style={{ marginTop: 8, display: "grid", gap: 6, maxWidth: 420 }}>
            <label style={{ fontSize: 12.5 }}>Reason <select value={reason} onChange={(e) => setReason(e.target.value as RejectReason)}>{REJECT_REASONS.map((r) => <option key={r} value={r}>{REJECT_REASON_LABELS[r]}</option>)}</select></label>
            <input maxLength={300} placeholder="Optional note" value={note} onChange={(e) => setNote(e.target.value)} />
            <div style={{ display: "flex", gap: 6 }}><button type="button" className="btn" disabled={busy} onClick={() => review("rejected")}>Confirm rejection</button><button type="button" className="btn" onClick={() => setRejecting(false)}>Cancel</button></div>
          </div>
        )}
        {msg && <p role={msg.ok ? "status" : "alert"} className={`notice ${msg.ok ? "ok" : "error"}`}>{msg.text} {msg.ok && msg.id && <Link href={`/retailers/${msg.id}`}>Open the lead</Link>}</p>}
      </div>
      <div className="meta">
        {c.acceptable && canWrite && <button type="button" className="btn" onClick={toggle} aria-expanded={open}>{open ? "Cancel" : "Review and accept"}</button>}
        {canWrite && !c.duplicateOf && c.review?.decision !== "rejected" && <button type="button" className="btn" onClick={() => setRejecting((x) => !x)}>Reject</button>}
        {canWrite && !c.duplicateOf && c.review?.decision !== "rejected" && c.review?.decision !== "deferred" && <button type="button" className="btn" disabled={busy} onClick={() => review("deferred")}>Not now</button>}
      </div>
    </div>
  );
}
