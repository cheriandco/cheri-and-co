/** B2C enquiry screens: the read-only data the live /b2c page needs, with every failure turned into a state the page can show.
 *  Runs as the signed-in user's own Supabase session (RLS applies, the organisation comes from the verified session). It never writes, never calls an AI provider
 *  and never throws to its caller: a broken enquiry read must not take the page down. Demo organisations return null and keep their sample screen. */
import { isLiveOrg } from "@/lib/auth/access";
import { PAGE_SIZE, type EnquiryFilters } from "@/lib/b2c-ui";
import { readEnquiry } from "@/lib/b2c-requirements";
import type { Customer } from "@/types";
import type { Enquiry, EnquiryDetail, Page } from "@/types/enquiry";
import { NotSetUpError, getEnquiry, listEnquiries } from "./b2c-live";
import { ctx, liveCustomer, liveCustomers, liveProduct } from "./live";

/** purchaseIntent: the customer's own wording says they are ready to buy (read from their messages, never stored). False when it cannot be read. */
export type EnquiryRowView = Enquiry & { customerName: string | null; purchaseIntent: boolean };
export type EnquiryListView =
  | { state: "ready"; items: EnquiryRowView[]; page: Page }
  | { state: "not_set_up" | "unavailable" };

const failureState = (e: unknown): "not_set_up" | "unavailable" => (e instanceof NotSetUpError ? "not_set_up" : "unavailable");

/** Ids of the listed enquiries whose customer messages say they are ready to buy. One batched read; a failed read just shows no badges. */
export async function readyToBuy(ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!ids.length) return out;
  try {
    const { supabase, orgId } = await ctx();
    const { data, error } = await supabase.from("enquiry_messages").select("enquiry_id, body").eq("org_id", orgId).eq("direction", "inbound").in("enquiry_id", ids);
    if (error) return out;
    const byEnquiry = new Map<string, string[]>();
    for (const m of (data ?? []) as { enquiry_id: string; body: string }[]) byEnquiry.set(m.enquiry_id, [...(byEnquiry.get(m.enquiry_id) ?? []), m.body]);
    for (const [id, bodies] of byEnquiry) if (readEnquiry(bodies.join("\n")).purchaseIntent) out.add(id);
  } catch { /* the badge is a convenience */ }
  return out;
}

/** The enquiry list with each customer's name. A customer lookup that fails only leaves the name out. */
export async function getEnquiryList(filters: EnquiryFilters): Promise<EnquiryListView | null> {
  if (!(await isLiveOrg())) return null;
  try {
    const { items, page } = await listEnquiries({ limit: PAGE_SIZE, offset: filters.offset, ...(filters.status === "all" ? {} : { status: filters.status }) });
    const names = new Map<string, string>();
    if (items.some((i) => i.customerId)) {
      try { for (const c of await liveCustomers()) names.set(c.id, c.name); } catch { /* names are a convenience */ }
    }
    const ready = await readyToBuy(items.map((i) => i.id));
    return { state: "ready", items: items.map((i) => ({ ...i, customerName: i.customerId ? (names.get(i.customerId) ?? null) : null, purchaseIntent: ready.has(i.id) })), page };
  } catch (e) {
    return { state: failureState(e) };
  }
}

export type EnquiryPageView =
  | { state: "ready"; detail: EnquiryDetail; customer: Customer | null; productName: string | null }
  | { state: "not_found" | "not_set_up" | "unavailable" };

/** One enquiry with its conversation, follow-ups and history, plus the customer and product it refers to. */
export async function getEnquiryPage(id: string): Promise<EnquiryPageView | null> {
  if (!(await isLiveOrg())) return null;
  try {
    const detail = await getEnquiry(id);
    if (!detail) return { state: "not_found" };
    let customer: Customer | null = null;
    let productName: string | null = null;
    if (detail.customerId) { try { customer = await liveCustomer(detail.customerId); } catch { /* shown as "no customer linked" */ } }
    if (detail.productId) { try { productName = (await liveProduct(detail.productId))?.name ?? null; } catch { /* optional */ } }
    return { state: "ready", detail, customer, productName };
  } catch (e) {
    return { state: failureState(e) };
  }
}
