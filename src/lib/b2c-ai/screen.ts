/** Deterministic first screen for a customer message. Pure. Sensitive messages never reach the AI: they get a holding reply and a reason for the owner.
 *  The patterns are the same ones the routine-reply policy uses (src/lib/b2c-auto/policy.ts), so there is one definition of "a person must handle this". */
import { CLAIM_WORDS, HARD, type EscalationCategory } from "@/lib/b2c-auto/policy";
import { SIGN_OFF } from "@/lib/b2c-live/reply";
import type { ReplyIntent } from "@/types/enquiry";

const INTENT_OF: Partial<Record<EscalationCategory, ReplyIntent>> = {
  angry_or_abusive: "complaint", legal_invoice_gst: "order_enquiry", refund_or_replacement: "return_refund_replacement", damaged_or_wrong: "complaint",
  complaint: "complaint", payment_or_order_status: "order_enquiry", allergy_or_safety: "claims_safety_enquiry", discount_or_negotiation: "discount_request",
  custom_order: "customisation_request", wholesale: "bulk_wholesale",
};
const INFLUENCER = /\b(collab\w*|influencer|barter|sponsor\w*|paid promo\w*|brand ambassador|affiliate|pr package|content creator|gifting)\b/i;

export interface Screened { intent: ReplyIntent; reason: string }

/** null = not sensitive: the AI may help. `hasApprovedFaq`: an approved FAQ matches, so a material or durability question may be answered from it. */
export function screenEnquiry(text: string, hasApprovedFaq: boolean): Screened | null {
  const t = text.trim();
  if (!t) return { intent: "unclear", reason: "The message is empty or has no text" };
  for (const h of HARD) { const intent = INTENT_OF[h.category]; if (intent && h.pattern.test(t)) return { intent, reason: h.reason }; }
  if (INFLUENCER.test(t)) return { intent: "influencer_collaboration", reason: "A collaboration or influencer request" };
  if (!hasApprovedFaq && CLAIM_WORDS.test(t)) return { intent: "claims_safety_enquiry", reason: "Asks about a material or durability claim that has not been approved" };
  return null;
}

const SORRY: ReadonlySet<ReplyIntent> = new Set(["complaint", "return_refund_replacement"]);
/** The only wording a sensitive message gets. It promises nothing: no refund, no replacement, no price, no date. */
export function holdingFor(intent: ReplyIntent): string {
  const lead = SORRY.has(intent)
    ? "Thank you for getting in touch. We are sorry to hear this. A member of our team will look into it personally and come back to you."
    : "Thank you for getting in touch. A member of our team will look into this personally and come back to you.";
  return `${lead}\n\n${SIGN_OFF}`;
}
