import type { EnquiryReading } from "@/lib/b2c-requirements";

/** List badge: shown only when the customer's own wording says they are ready to buy. Nothing is stored or scored. */
export function PurchaseIntentBadge({ show }: { show: boolean }) {
  return show ? <span className="badge champagne" data-testid="purchase-intent">Ready to buy</span> : null;
}

/** Detail panel: what the customer said they want, and what they have not said. Read from their messages each time; never saved. */
export function EnquiryReadingPanel({ reading }: { reading: EnquiryReading }) {
  return (
    <div className="card" style={{ padding: 14, boxShadow: "none" }} data-testid="enquiry-reading">
      <div className="eyebrow">What the customer is asking · read from their messages</div>
      <p style={{ margin: "6px 0 10px", fontWeight: 600 }} data-testid="intent-label">
        {reading.intentLabel}
        {reading.purchaseIntent && <> <PurchaseIntentBadge show /></>}
      </p>
      <dl style={{ margin: 0, display: "grid", gridTemplateColumns: "max-content 1fr", gap: "4px 14px" }}>
        {reading.requirements.map((r) => (
          <div key={r.key} style={{ display: "contents" }}>
            <dt className="muted">{r.label}</dt>
            <dd style={{ margin: 0 }} data-testid={`req-${r.key}`}>{r.value ?? <span className="muted">Not stated yet</span>}</dd>
          </div>
        ))}
      </dl>
      <p className="muted" style={{ margin: "10px 0 0", fontSize: 12 }}>
        {reading.missing.length ? `Not stated yet: ${reading.missing.join(", ").toLowerCase()}. ` : "Everything above was stated by the customer. "}
        Worked out from the customer&apos;s words only, not saved, and never sent to anyone.
      </p>
    </div>
  );
}
