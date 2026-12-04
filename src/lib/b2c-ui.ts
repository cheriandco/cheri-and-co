/** B2C enquiry screens: the pure rules the screens follow. No I/O, no React. The server still decides what is allowed (state guards live in the database);
 *  these rules only decide what to OFFER and how to WORD it, so a person is never shown a button the server will refuse for a predictable reason.
 *  Nothing on these screens sends a message to a customer: "approved" means a person approved the wording, "sent" means a person says they sent it outside the app. */
import { ENQUIRY_SOURCES, ENQUIRY_STATUSES, type ReplyIntent, type EnquiryDetail, type EnquiryFollowUp, type EnquiryMessage, type EnquirySource, type EnquiryStatus, type MessageStatus } from "@/types/enquiry";

export const SOURCE_LABELS: Record<EnquirySource, string> = {
  instagram: "Instagram", whatsapp: "WhatsApp", email: "Email", phone: "Phone call", website: "Website", walk_in: "Walk-in", marketplace: "Marketplace", other: "Other",
};
export const SOURCE_OPTIONS: [string, string][] = ENQUIRY_SOURCES.map((s) => [s, SOURCE_LABELS[s]]);

export const STATUS_LABELS: Record<EnquiryStatus, string> = {
  new: "New", draft_ready: "Draft ready", awaiting_approval: "Awaiting approval", approved: "Approved", replied: "Replied", closed: "Closed",
};
/** Badge tones use the existing badge classes. `new` and `awaiting_approval` ask for attention. */
export const STATUS_TONE: Record<EnquiryStatus, string> = {
  new: "rose", draft_ready: "info", awaiting_approval: "champagne", approved: "sage", replied: "sage", closed: "",
};

export const MESSAGE_STATUS_LABELS: Record<MessageStatus, string> = {
  received: "Received", draft: "Draft", pending_approval: "Waiting in Approvals", approved: "Approved, not sent", rejected: "Rejected", sent_manually: "Recorded as sent", auto_replied: "Answered automatically",
};

export const STATUS_FILTERS: { id: string; label: string }[] = [{ id: "all", label: "All" }, ...ENQUIRY_STATUSES.map((s) => ({ id: s, label: STATUS_LABELS[s] }))];

export const INTENT_LABELS: Record<ReplyIntent, string> = {
  product_enquiry: "Product enquiry", availability_enquiry: "Availability enquiry", price_enquiry: "Price enquiry", material_enquiry: "Material enquiry",
  claims_safety_enquiry: "Anti-tarnish / waterproof / skin-safety enquiry", order_enquiry: "Order-related enquiry", return_refund_replacement: "Return, refund or replacement",
  complaint: "Complaint", discount_request: "Discount request", bulk_wholesale: "Bulk or wholesale enquiry", customisation_request: "Customisation request",
  influencer_collaboration: "Influencer or collaboration enquiry", general_enquiry: "General enquiry", unclear: "Unclear intent",
};

export const PAGE_SIZE = 25;
export interface EnquiryFilters { status: EnquiryStatus | "all"; offset: number }
/** The list filter from the URL. Anything unrecognised falls back to the default instead of reaching the API (which would answer 400). */
export function readEnquiryFilters(q: { status?: string; offset?: string }): EnquiryFilters {
  const status = (ENQUIRY_STATUSES as readonly string[]).includes(q.status ?? "") ? (q.status as EnquiryStatus) : "all";
  const raw = q.offset ?? "";
  const offset = /^\d{1,6}$/.test(raw) && Number(raw) % PAGE_SIZE === 0 ? Number(raw) : 0;
  return { status, offset };
}

/** The reply a person is working on: the newest outbound message. Older replies (rejected, sent) are history. */
export function currentReply(messages: EnquiryMessage[]): EnquiryMessage | null {
  const out = messages.filter((m) => m.direction === "outbound");
  return out.length ? out[out.length - 1] : null;
}

export interface ReplyActions {
  /** Edit the wording (a draft, or a rejected reply: editing it makes it a draft again). */
  edit: boolean;
  /** Send the draft to Approvals. */
  submit: boolean;
  /** Record that a person sent the approved reply outside this app. */
  markSent: boolean;
  /** The reply is in the Approval Centre: a link is offered, nothing else. */
  inApprovals: boolean;
}
/** What may be done with a reply in each state. Mirrors the database's state machine (draft, then pending, then approved or rejected; rejected can be edited
 *  back to a draft; approved can be recorded as sent). A closed enquiry offers nothing: the database refuses changes there. */
export function replyActions(reply: MessageStatus | null, enquiryClosed: boolean): ReplyActions {
  const none: ReplyActions = { edit: false, submit: false, markSent: false, inApprovals: false };
  if (!reply || enquiryClosed) return { ...none, inApprovals: reply === "pending_approval" };
  return {
    edit: reply === "draft" || reply === "rejected",
    submit: reply === "draft",
    markSent: reply === "approved",
    inApprovals: reply === "pending_approval",
  };
}

export type DraftOffer = "create" | "regenerate" | "none";
/** Whether to offer a new draft. One live reply (draft or pending) is allowed per enquiry: a draft can be regenerated, a pending one cannot be touched.
 *  Rejected, approved and sent replies are history and do not block a new draft. */
export function draftOffer(d: Pick<EnquiryDetail, "status" | "messages">): DraftOffer {
  if (d.status === "closed") return "none";
  const reply = currentReply(d.messages);
  if (reply?.status === "pending_approval") return "none";
  if (reply?.status === "draft") return "regenerate";
  return "create";
}

/** One plain sentence about what happens next. It states what the data says and never implies anything was delivered. */
export function nextStep(d: Pick<EnquiryDetail, "status" | "messages" | "followUps">): string {
  const reply = currentReply(d.messages);
  switch (d.status) {
    case "closed": return "This enquiry is closed. Reopen it to work on it again.";
    case "awaiting_approval": return "The reply is waiting in Approvals. An approver decides; nothing is sent.";
    case "approved": return "The reply is approved. Send it yourself outside this app, then record that you sent it.";
    case "replied": return "A person recorded that the reply was sent. Add a follow-up if you need to check back.";
    case "draft_ready": return reply?.status === "rejected" ? "The reply was rejected. Edit it or draft a new one." : "A draft is ready. Read it, edit it if needed, then send it to Approvals.";
    default: return d.followUps.some((f) => f.status === "open") ? "Draft a reply. A follow-up is already open." : "Draft a reply from the products below, or record a follow-up.";
  }
}

export const openFollowUp = (f: EnquiryFollowUp[]): EnquiryFollowUp | null => f.find((x) => x.status === "open") ?? null;

/** A customer-facing status never appears here: these labels are for the team. */
export function followUpLabel(f: Pick<EnquiryFollowUp, "status">): string {
  return f.status === "open" ? "Open" : f.status === "postponed" ? "Postponed" : "Done";
}

export function whenText(iso: string | null | undefined): string {
  if (!iso) return "No date";
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? "No date" : t.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
}
export function dayText(iso: string | null | undefined): string {
  if (!iso) return "No date";
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? "No date" : t.toLocaleDateString("en-IN", { dateStyle: "medium" });
}

/** The list line for an enquiry: its subject, cut to a readable length. */
export const clipLine = (s: string, n = 90): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** The sentence for a refused or failed call. The server's own explanation wins (for example the claim-guard issues or a stale-text refusal). */
export function failureSentence(r: { status: number; data: { error?: string; issues?: string[] } }): string {
  if (r.status === 403) return "You do not have permission to do this.";
  if (r.status === 401) return "Please sign in again.";
  if (r.status === 503) return r.data.error ?? "Customer enquiries are not set up yet.";
  const base = r.data.error ?? "Something went wrong. Please try again.";
  return r.data.issues?.length ? `${base} ${r.data.issues.join("; ")}` : base;
}
