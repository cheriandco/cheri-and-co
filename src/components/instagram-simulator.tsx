"use client";
import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { DashboardCard, SectionHeader } from "@/components/ui";

interface Result { handled: "auto_replied" | "escalated"; steps: string[]; decision: { reply?: string; reason?: string; nextAction?: string; category?: string; owner?: string }; send: { label: string } | null; enquiryId: string | null; recorded: string }

/** Runs a message through the routine-reply policy as if it came from Instagram. Simulation only: nothing is sent, and the result says so. Development use: records it creates are marked TEST / [SIMULATED], handles must be fake test handles, and it is unavailable in production. */
export function InstagramSimulator() {
  const router = useRouter();
  const [handle, setHandle] = useState("@asha.test");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [res, setRes] = useState<Result | null>(null);

  async function run() {
    setBusy(true); setErr(""); setRes(null);
    try {
      const r = await fetch("/api/b2c/instagram-simulation", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ handle, text }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) setErr(j.error ?? "The simulation failed."); else { setRes(j.data); router.refresh(); }
    } catch { setErr("Could not reach the server."); } finally { setBusy(false); }
  }
  return (
    <DashboardCard>
      <SectionHeader title="Instagram message simulator" extra={<span className="badge champagne plain">Simulation · not connected to Instagram</span>} />
      <p className="muted" style={{ fontSize: 12.5, marginTop: 0 }}>Try a customer message. Routine product and FAQ questions get an automatic reply, but here nothing is sent. Complaints, refunds, discounts, wholesale and anything uncertain go to Ayush. Live sending needs authorised Meta credentials.</p>
      <form onSubmit={(e) => { e.preventDefault(); run(); }} style={{ display: "grid", gap: 8, maxWidth: 520 }} aria-label="Simulate an Instagram message">
        <input value={handle} onChange={(e) => setHandle(e.target.value)} aria-label="Instagram handle" placeholder="@handle" />
        <textarea value={text} onChange={(e) => setText(e.target.value)} aria-label="Customer message" rows={3} maxLength={2000} placeholder="What the customer wrote" />
        <button className="btn primary" type="submit" disabled={busy || !text.trim()}>{busy ? "Running…" : "Run simulation"}</button>
      </form>
      {err && <p role="alert" className="notice error">{err}</p>}
      {res && (
        <div role="status" style={{ marginTop: 12, fontSize: 13 }}>
          <strong>{res.handled === "auto_replied" ? "Automatic reply (SIMULATED, not sent through Instagram)" : `Escalated to ${res.decision.owner ?? "Ayush"}`}</strong>
          {res.handled === "auto_replied" ? <p style={{ whiteSpace: "pre-wrap" }}>{res.decision.reply}</p> : <p>{res.decision.reason}. Next: {res.decision.nextAction}</p>}
          <ol style={{ paddingLeft: 18, margin: "6px 0" }}>{res.steps.map((s) => <li key={s}>{s}</li>)}</ol>
          <p className="muted" style={{ margin: 0 }}>{res.recorded} {res.enquiryId && <Link href={`/b2c?enquiry=${res.enquiryId}`}>Open the enquiry</Link>}</p>
        </div>
      )}
    </DashboardCard>
  );
}
