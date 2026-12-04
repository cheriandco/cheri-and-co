/** B2B won lead -> customer / order handoff (milestone B-7), live organisations only. The activity-log row is written by the database function itself, in the same transaction. Everything that must be atomic happens in the database function
 *  public.complete_lead_handoff (one transaction: link or create the customer, link or create the order, record the handoff and the activity-log row). This file
 *  only calls it, reads the candidates, and maps its refusals to HTTP statuses. It reuses the existing customer and order readers; it creates nothing itself.
 *
 *  The migration is not applied until the owner applies it: until then every call throws HandoffNotSetUpError (the API answers 503), while the Orchestrator's
 *  count quietly reports "unknown" so the dashboard keeps working. */
import { ConflictError } from "@/lib/auth/access";
import { isUuid, toRpcArgs, type HandoffCandidates, type HandoffInput, type HandoffRecord, type HandoffSummary } from "@/lib/b2b-handoff";
import type { Customer, Order } from "@/types";
import { customerIdentityConflict } from "./customer-conflict";
import { ctx, fail, liveCustomer, liveOrder } from "./live";

export class HandoffNotSetUpError extends Error {
  constructor() { super("The customer/order handoff is not set up yet. Its database migration has not been applied."); this.name = "HandoffNotSetUpError"; }
}
/** A customer matching the new one already exists. `matches` are the ids to link instead; nothing was created. */
export class HandoffDuplicateCustomerError extends ConflictError {
  constructor(message: string, readonly matches: string[]) { super(message); this.name = "HandoffDuplicateCustomerError"; }
}
type DbError = { code?: string; message: string; details?: string | null };
const notSetUp = (e: DbError) => ["PGRST202", "42883", "42P01", "PGRST205"].includes(e.code ?? "") || /complete_lead_handoff|lead_handoff_candidates|b2b_handoff_summary|lead_handoffs|schema cache/i.test(e.message);
function check(error: DbError | null): void {
  if (!error) return;
  if (notSetUp(error)) throw new HandoffNotSetUpError();
  const clash = customerIdentityConflict(error); // checked before the generic 23505 below, which means "handoff changed by someone else"
  if (clash) throw clash;
  if (error.code === "P0001") {
    let matches: string[] = [];
    try { const d = JSON.parse(error.details ?? "[]"); if (Array.isArray(d)) matches = d.filter(isUuid); } catch { /* no detail */ }
    throw matches.length ? new HandoffDuplicateCustomerError(error.message, matches) : new ConflictError(error.message);
  }
  if (error.code === "23505") throw new ConflictError("This handoff was changed by someone else at the same moment. Reload and check it.");
  fail(error);
}

export interface HandoffView extends HandoffCandidates { linkedCustomer: Customer | null; linkedOrder: Order | null }

/** The handoff screen's data for one lead: the retailer, the recorded handoff (if any), customers that match the retailer and orders that could be linked, plus the
 *  linked customer and order read through the existing customer and order services. null when the lead is not in this organisation. */
export async function liveHandoffView(leadId: string): Promise<HandoffView | null> {
  if (!isUuid(leadId)) return null;
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.rpc("lead_handoff_candidates", { p_org_id: orgId, p_lead_id: leadId });
  check(error);
  if (!data) return null;
  const view = data as HandoffCandidates;
  const [linkedCustomer, linkedOrder] = await Promise.all([
    view.handoff?.customer_id ? liveCustomer(view.handoff.customer_id) : null,
    view.handoff?.order_id ? liveOrder(view.handoff.order_id) : null,
  ]);
  return { ...view, linkedCustomer, linkedOrder };
}

export interface HandoffResult { outcome: "created" | "updated" | "unchanged"; handoff: HandoffRecord; customer: Customer | null; order: Order | null }

/** Runs the handoff. The organisation comes from the session; the lead from the URL. Throws ConflictError (409) for every refusal the database explains. */
export async function liveCompleteHandoff(leadId: string, input: HandoffInput): Promise<HandoffResult | null> {
  if (!isUuid(leadId)) return null;
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.rpc("complete_lead_handoff", { p_org_id: orgId, p_lead_id: leadId, ...toRpcArgs(input) });
  if (error && error.code === "P0001" && /^That lead does not exist/.test(error.message)) return null;
  check(error);
  const raw = data as { outcome: HandoffResult["outcome"]; handoff: HandoffRecord; customer: Record<string, unknown> | null; order: Record<string, unknown> | null };
  const [customer, order] = await Promise.all([raw.handoff.customer_id ? liveCustomer(raw.handoff.customer_id) : null, raw.handoff.order_id ? liveOrder(raw.handoff.order_id) : null]);
  return { outcome: raw.outcome, handoff: raw.handoff, customer, order };
}

/** Won leads by handoff state, or null when it cannot be known (not set up, or a read fault). Read only. */
export async function liveHandoffSummary(): Promise<HandoffSummary | null> {
  try {
    const { supabase, orgId } = await ctx();
    const { data, error } = await supabase.rpc("b2b_handoff_summary", { p_org_id: orgId });
    if (error || !data) return null;
    return data as HandoffSummary;
  } catch { return null; }
}

/** The won B2B leads this customer was handed off from (newest first, up to 20), with each retailer's name. Empty when none or when the feature is not set up. Read only. */
export async function liveHandoffsForCustomer(customerId: string): Promise<{ handoffId: string; leadId: string; retailerId: string; business: string; status: string; at: string }[]> {
  if (!isUuid(customerId)) return [];
  try {
    const { supabase, orgId } = await ctx();
    const { data, error } = await supabase.from("lead_handoffs").select("id, lead_id, retailer_id, status, created_at").eq("org_id", orgId).eq("customer_id", customerId).order("created_at", { ascending: false }).limit(20);
    if (error || !data?.length) return [];
    const rows = data as { id: string; lead_id: string; retailer_id: string; status: string; created_at: string }[];
    const names = await supabase.from("retailers").select("id, business").eq("org_id", orgId).in("id", rows.map((r) => r.retailer_id));
    const byId = new Map(((names.data ?? []) as { id: string; business: string }[]).map((r) => [r.id, r.business]));
    return rows.map((r) => ({ handoffId: r.id, leadId: r.lead_id, retailerId: r.retailer_id, business: byId.get(r.retailer_id) ?? "A retailer", status: r.status, at: r.created_at }));
  } catch { return []; }
}

/** Retires a wrong handoff: owner/admin only (the database checks), with a written reason. The record is kept and marked corrected; the customer, the order and the lead's stage
 *  are not touched. null when the lead is not in this organisation. */
export async function liveCorrectHandoff(leadId: string, reason: string): Promise<HandoffRecord | null> {
  if (!isUuid(leadId)) return null;
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.rpc("correct_lead_handoff", { p_org_id: orgId, p_lead_id: leadId, p_reason: reason });
  if (error && error.code === "P0001" && /^That lead does not exist/.test(error.message)) return null;
  check(error);
  return (data as { handoff: HandoffRecord }).handoff;
}
