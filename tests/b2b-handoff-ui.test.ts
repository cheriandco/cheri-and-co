/** B2B handoff panel (B-7): server-rendered markup for each state. The client behaviour (fetching, submitting) is covered by the API and database tests;
 *  there is no browser DOM in this test setup. */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { HandoffRecord } from "@/lib/b2b-handoff";
import type { HandoffView } from "@/services/b2b-handoff";

vi.mock("next/link", () => ({ default: ({ href, children, ...r }: { href: string; children: ReactNode }) => createElement("a", { href, ...r }, children) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

const rec = (o: Partial<HandoffRecord> = {}): HandoffRecord => ({
  id: "h1", org_id: "o", lead_id: "l", retailer_id: "r", customer_id: "c1", customer_origin: "linked", order_id: null, order_origin: "none", status: "completed", pending_reason: null,
  created_by: "u", created_at: "2026-11-18T10:00:00Z", completed_at: "2026-11-18T10:00:00Z", completed_by: "u", voided_at: null, voided_by: null, void_reason: null, ...o,
});
const view = (o: Partial<HandoffView> = {}): HandoffView => ({
  lead: { id: "l", stage: "won", retailer_id: "r" }, retailer: { id: "r", business: "Aurelia", contact: "Asha Rao", email: "asha@aurelia.in", phone: null, instagram: null, location: "Pune" },
  handoff: null, corrections: [], customers: [], orders: [], linkedCustomer: null, linkedOrder: null, ...o,
});
const customer = { id: "c1", name: "Asha Rao", instagram: "", phone: "", email: "", city: "Pune", firstSeen: "1 Nov 2026", interests: [], amazonClicks: 0, flipkartClicks: 0, purchases: 0 };
const render = async (v: HandoffView, canWrite = true) => {
  const { HandoffBody } = await import("@/components/handoff-panel");
  return renderToStaticMarkup(createElement(HandoffBody, { view: v, canWrite, onDone: () => undefined, leadId: "l" }));
};

describe("handoff panel", () => {
  it("not handed off: says so, offers a pre-filled new customer when nothing matches, and states that a won lead is not a paid order", async () => {
    const html = await render(view());
    expect(html).toMatch(/Not handed off yet/);
    expect(html).toMatch(/not a paid or delivered order/);
    expect(html).toMatch(/Nothing is sent to anyone/);
    expect(html).toMatch(/value="Asha Rao"/);                       // new-customer draft from the retailer contact
    expect(html).toMatch(/value="asha@aurelia.in"/);
    expect(html).not.toMatch(/Link an existing customer/);          // none to offer
    expect(html).toMatch(/Record handoff/);
  });
  it("matching customers are offered for linking with the reason, and are described as suggestions", async () => {
    const html = await render(view({ customers: [{ id: "c1", name: "Asha Rao", email: "asha@aurelia.in", phone: null, instagram: null, city: "Pune", reasons: ["email"] }] }));
    expect(html).toMatch(/Link an existing customer/);
    expect(html).toMatch(/same email/);
    expect(html).toMatch(/a suggestion, not proof/);
  });
  it("completed: shows the linked customer, order state and dates, and no form", async () => {
    const html = await render(view({ handoff: rec(), linkedCustomer: customer }));
    expect(html).toMatch(/Completed/);
    expect(html).toMatch(/href="\/customers\/c1"/);
    expect(html).toMatch(/Asha Rao/);
    expect(html).toMatch(/No order recorded/);
    expect(html).not.toMatch(/Record handoff|Update handoff/);
  });
  it("completed with an order shows its total and status, and where it came from", async () => {
    const html = await render(view({ handoff: rec({ order_id: "o1", order_origin: "created" }), linkedCustomer: customer, linkedOrder: { id: "o1", customerId: "c1", retailerId: "r", channel: "b2b", status: "new", total: 45000, lineItems: [], orderedAt: "2026-11-18T10:00:00Z" } }));
    expect(html).toMatch(/₹45,000/);
    expect(html).toMatch(/new/);
    expect(html).toMatch(/New order added from this lead/);
  });
  it("pending: explains exactly what is missing and keeps the form so it can be finished", async () => {
    const html = await render(view({ handoff: rec({ status: "pending", pending_reason: "order_details_missing", order_origin: null, completed_at: null }), linkedCustomer: customer }));
    expect(html).toMatch(/Pending/);
    expect(html).toMatch(/needs a total above zero/);
    expect(html).toMatch(/No order was created/);
    expect(html).toMatch(/Update handoff/);
    expect(html).not.toMatch(/1\. Customer/);                       // the customer is already linked
    expect(html).toMatch(/2\. Order/);
  });
  it("corrections are listed with their reason and the record is said to be kept; the correction form is offered only to a person who may correct", async () => {
    const corrected = [{ id: "x1", customer_id: "c0", order_id: null, created_at: "2026-11-17T10:00:00Z", voided_at: "2026-11-18T09:00:00Z", void_reason: "Linked the wrong buyer", voided_by: "u" }];
    const { HandoffBody } = await import("@/components/handoff-panel");
    const draw = (canCorrect: boolean, handoff: HandoffRecord | null) => renderToStaticMarkup(createElement(HandoffBody, { view: view({ handoff, corrections: corrected, linkedCustomer: customer }), canWrite: true, canCorrect, onDone: () => undefined, leadId: "l" }));
    expect(draw(false, null)).toMatch(/Linked the wrong buyer. The record is kept/);
    expect(draw(true, rec())).toMatch(/Correct this handoff \(owner or admin\)/);
    expect(draw(false, rec())).not.toMatch(/Correct this handoff/);
    expect(draw(true, null)).not.toMatch(/Correct this handoff/);          // nothing active to correct
  });
  it("a viewer sees the state but no form", async () => {
    expect(await render(view(), false)).toMatch(/can view the handoff but not record it/);
    const html = await render(view({ handoff: rec({ status: "pending", pending_reason: "customer_not_chosen", customer_id: null, customer_origin: null, order_origin: null, completed_at: null }) }), false);
    expect(html).toMatch(/No customer is linked yet/);
    expect(html).not.toMatch(/Record handoff|Update handoff/);
  });
});
