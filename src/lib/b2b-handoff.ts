/** B2B won lead -> customer / order handoff (milestone B-7): request parsing, the states and the plain-language text. Pure functions.
 *  Nothing here invents a customer, an order or an amount: the person supplies every value, and anything left out leaves the handoff pending. */
import { parseCustomerInput, parseOrderInput, type CustomerInput } from "./validate";

export type HandoffStatus = "pending" | "completed";
export type PendingReason = "customer_not_chosen" | "order_not_decided" | "order_details_missing";
export type Origin = "linked" | "created";

export interface HandoffRecord {
  id: string; org_id: string; lead_id: string; retailer_id: string; customer_id: string | null; customer_origin: Origin | null;
  order_id: string | null; order_origin: Origin | "none" | null; status: HandoffStatus; pending_reason: PendingReason | null;
  created_by: string | null; created_at: string; completed_at: string | null; completed_by: string | null;
  voided_at: string | null; voided_by: string | null; void_reason: string | null;
}
/** A retired handoff: kept as history, never deleted. */
export interface HandoffCorrection { id: string; customer_id: string | null; order_id: string | null; created_at: string; voided_at: string; void_reason: string; voided_by: string | null }
export interface CandidateCustomer { id: string; name: string; email: string | null; phone: string | null; instagram: string | null; city: string | null; reasons: string[] }
export interface CandidateOrder { id: string; status: string; total: number; channel: string; ordered_at: string; customer_id: string | null; line_items: number }
export interface HandoffCandidates {
  lead: { id: string; stage: string; retailer_id: string };
  retailer: { id: string; business: string; contact: string | null; email: string | null; phone: string | null; instagram: string | null; location: string | null };
  handoff: HandoffRecord | null; corrections: HandoffCorrection[]; customers: CandidateCustomer[]; orders: CandidateOrder[];
}
export interface HandoffSummary {
  won_leads: number; completed: number; pending: number; awaiting: number;
  /** Active handoffs whose lead has since been moved out of Won: handoff status and Won status are separate facts. */ handed_off_not_won: number; /** Handoffs retired by a correction (kept as history). */ corrected: number;
  awaiting_leads: { lead_id: string; retailer_id: string; business: string; won_at: string | null }[];
}

export type CustomerChoice = { mode: "link"; id: string } | ({ mode: "create" } & CustomerInput);
export type OrderChoice = { mode: "none" } | { mode: "link"; id: string } | { mode: "create"; total: number | null; lineItems: Record<string, unknown>[]; orderedAt: string | null };
export interface HandoffInput { customer: CustomerChoice | null; order: OrderChoice | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
type Parsed = { ok: true; value: HandoffInput } | { ok: false; error: string };
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** { customer?: {mode:"link",id} | {mode:"create",name,...}, order?: {mode:"none"} | {mode:"link",id} | {mode:"create",total?,lineItems?,orderedAt?} }.
 *  Missing or null parts are allowed (they leave that part undecided). Anything malformed is refused, and the lead, retailer, organisation and creator are never read from the body. */
export function parseHandoffInput(body: unknown): Parsed {
  if (!isObj(body)) return { ok: false, error: "Send a JSON object." };
  let customer: CustomerChoice | null = null, order: OrderChoice | null = null;
  const c = body.customer;
  if (c !== undefined && c !== null) {
    if (!isObj(c)) return { ok: false, error: "The customer choice is not valid." };
    if (c.mode === "link") { if (!isUuid(c.id)) return { ok: false, error: "Choose a customer to link." }; customer = { mode: "link", id: c.id }; }
    else if (c.mode === "create") {
      const parsed = parseCustomerInput(c);
      if (!parsed) return { ok: false, error: "The new customer needs a name (up to 200 characters); check the other fields too." };
      customer = { mode: "create", ...parsed };
    } else return { ok: false, error: "The customer mode must be link or create." };
  }
  const o = body.order;
  if (o !== undefined && o !== null) {
    if (!isObj(o)) return { ok: false, error: "The order choice is not valid." };
    if (o.mode === "none") order = { mode: "none" };
    else if (o.mode === "link") { if (!isUuid(o.id)) return { ok: false, error: "Choose an order to link." }; order = { mode: "link", id: o.id }; }
    else if (o.mode === "create") {
      // shared order rules (total range, line-item shape, date) come from the existing order parser; a blank total is allowed here and means "details missing"
      const blank = o.total === undefined || o.total === null || o.total === "";
      const parsed = parseOrderInput({ channel: "b2b", status: "new", total: blank ? 0 : o.total, lineItems: o.lineItems, orderedAt: o.orderedAt });
      if (!parsed) return { ok: false, error: "The order details are not valid: check the total, the line items and the date." };
      order = { mode: "create", total: blank || parsed.total <= 0 ? null : parsed.total, lineItems: parsed.lineItems, orderedAt: parsed.orderedAt };
    } else return { ok: false, error: "The order mode must be none, link or create." };
  }
  return { ok: true, value: { customer, order } };
}

/** The JSON the database function takes. */
export function toRpcArgs(i: HandoffInput): { p_customer: Record<string, unknown> | null; p_order: Record<string, unknown> | null } {
  const c = i.customer, o = i.order;
  return {
    p_customer: c === null ? null : c.mode === "link" ? { mode: "link", id: c.id } : { mode: "create", name: c.name, email: c.email, phone: c.phone, instagram: c.instagram, city: c.city, interests: c.interests },
    p_order: o === null ? null : o.mode === "create" ? { mode: "create", ...(o.total === null ? {} : { total: o.total }), lineItems: o.lineItems, ...(o.orderedAt ? { orderedAt: o.orderedAt } : {}) } : o,
  };
}

export const STATUS_LABEL: Record<HandoffStatus, string> = { pending: "Pending", completed: "Completed" };
/** Why a handoff is pending, in words a person can act on. */
export function pendingText(reason: PendingReason | null): string {
  switch (reason) {
    case "customer_not_chosen": return "No customer is linked yet. Link an existing customer or add a new one.";
    case "order_not_decided": return "A customer is linked. Decide about an order: link an existing one, add a new one with its total, or record that there is no order yet.";
    case "order_details_missing": return "A new order needs a total above zero, and none was given. No order was created. Add the total to finish, or record that there is no order yet.";
    default: return "";
  }
}
export const originText = (o: Origin | "none" | null, what: "customer" | "order"): string => (o === "created" ? `New ${what} added from this lead` : o === "linked" ? `Existing ${what} linked` : o === "none" ? "No order recorded" : "Not set");
export const reasonText: Record<string, string> = {
  email: "same email", phone: "same phone number", instagram: "same Instagram handle", order_for_this_retailer: "has an order for this retailer", earlier_handoff_for_this_retailer: "linked to this retailer before",
};
/** Pre-fills the "new customer" form from the retailer; the person confirms or edits every field. Nothing is saved from it until they submit. */
export function customerDraft(r: { business: string; contact: string | null; email: string | null; phone: string | null; instagram: string | null; location: string | null }): CustomerInput {
  const real = (v: string | null) => (v && v.trim() && v.trim().toLowerCase() !== "not recorded" ? v.trim() : null);
  return { name: real(r.contact) ?? r.business, email: real(r.email), phone: real(r.phone), instagram: real(r.instagram), city: real(r.location), interests: [] };
}
/** Won leads waiting for a person: the Orchestrator may point at these, never act on them. */
export const awaitingText = (s: HandoffSummary): string =>
  s.awaiting === 0 ? "No won leads are waiting for a handoff." : `${s.awaiting} won lead${s.awaiting === 1 ? " is" : "s are"} waiting for a customer/order handoff${s.pending ? `, and ${s.pending} handoff${s.pending === 1 ? " is" : "s are"} pending` : ""}. A person has to do each one.`;

export const MAX_REASON = 500;
/** { reason }: why the handoff is wrong. Required, 1 to 500 characters once trimmed. */
export function parseCorrectionInput(body: unknown): { ok: true; reason: string } | { ok: false; error: string } {
  const reason = isObj(body) && typeof body.reason === "string" ? body.reason.trim() : "";
  if (!reason) return { ok: false, error: "A correction needs a written reason." };
  if (reason.length > MAX_REASON) return { ok: false, error: `The reason must be ${MAX_REASON} characters or fewer.` };
  return { ok: true, reason };
}
