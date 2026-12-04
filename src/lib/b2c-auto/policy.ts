/** B2C automatic-reply policy. Pure. Decides whether a routine Instagram message may get an automatic reply, or must go to Ayush.
 *
 *  An automatic reply is allowed only when ALL of these hold: nothing in the message needs a person, the answer comes from an approved FAQ or from
 *  verified catalogue records, the reply passes the claim guard, and the Meta messaging window is open. Anything else is escalated with a reason and a next action.
 *  Prices, stock and material properties are never stated here: stock and prices live in Tally, and no claim has been approved. */
import { analyseEnquiry, recommendProducts } from "@/lib/b2c-live/recommend";
import { replyViolations, templateReply } from "@/lib/b2c-live/reply";
import type { Product } from "@/types";
import type { ProductRecommendation } from "@/types/enquiry";

export const ESCALATION_OWNER = "Ayush";
/** Meta's standard messaging window for replying to a customer's message. A reply outside it needs a person, under Meta's human-agent provisions; this app does not use those. */
export const MESSAGING_WINDOW_HOURS = 24;

export const ESCALATION_CATEGORIES = [
  "angry_or_abusive", "legal_invoice_gst", "refund_or_replacement", "damaged_or_wrong", "complaint", "payment_or_order_status", "allergy_or_safety",
  "discount_or_negotiation", "custom_order", "wholesale", "unapproved_claim", "price_or_stock", "purchase_intent", "uncertain", "unsupported_claim_in_reply", "outside_messaging_window", "empty",
] as const;
export type EscalationCategory = (typeof ESCALATION_CATEGORIES)[number];

/** Approved by the owner. There is no built-in FAQ: the client supplies and approves them. */
export interface ApprovedFaq { id: string; topic: string; keywords: readonly string[]; answer: string; approvedBy: string }

/** Checked in this order; the first match decides. These always go to a person, even when an approved FAQ would also match. */
export const HARD: readonly { category: EscalationCategory; pattern: RegExp; reason: string; next: string; priority: "high" | "medium" }[] = [
  { category: "angry_or_abusive", pattern: /\b(fraud|scam|scammers?|cheat(ed|ing|ers?)?|worst|useless|idiot|stupid|fuck\w*|bakwas|bekar|chor|ghatiya|rubbish)\b|!{3,}/i, reason: "The customer is angry or abusive", next: "Call or write personally, calmly, and do not use a template", priority: "high" },
  { category: "legal_invoice_gst", pattern: /\b(gst|gstin|invoice|tax invoice|legal|lawyer|consumer court|bill copy)\b/i, reason: "A legal, invoice or GST matter", next: "Answer from Tally records; do not reply from memory", priority: "high" },
  { category: "refund_or_replacement", pattern: /\b(refund|replacement|replace|exchange|money back|return (it|this|the))\b|paisa wapas/i, reason: "A refund, replacement or return request", next: "Check the order in Tally, then decide and reply personally", priority: "high" },
  { category: "damaged_or_wrong", pattern: /\b(damag\w*|broken|broke|defect\w*|wrong (item|product|size|colou?r|piece)|not what i ordered|torn|missing (piece|item|part)|toot\w*)\b/i, reason: "A damaged, defective or wrong product", next: "Ask for a photo, check the order in Tally, and reply personally", priority: "high" },
  { category: "complaint", pattern: /\b(complain\w*|disappoint\w*|not happy|unhappy|poor quality|bad quality|problem with|issue with)\b/i, reason: "A complaint", next: "Reply personally and note the outcome", priority: "high" },
  { category: "payment_or_order_status", pattern: /\b(payment|paid|upi|transaction|order status|where is my order|track\w*|not (yet )?(received|delivered)|cod|delivery status|kab aayega|order kab)\b/i, reason: "A payment or order-status question", next: "Check the order in Tally. A WhatsApp cart is not an order until it is recorded there", priority: "high" },
  { category: "allergy_or_safety", pattern: /\b(allerg\w*|nickel|lead[- ]free|skin (reaction|rash)|rash|irritat\w*|safe for|sensitive skin|toxic|hypoallergenic)\b/i, reason: "A skin, allergy or material-safety question", next: "Do not answer from memory; reply personally with confirmed information only", priority: "high" },
  { category: "discount_or_negotiation", pattern: /\b(discount|offers?|coupon|promo\w*|cheaper|best price|bargain|negotiat\w*|last price|less price|price kam|kam karo)\b/i, reason: "A discount or price negotiation", next: "Decide personally; no discount is promised automatically", priority: "medium" },
  { category: "custom_order", pattern: /\b(custom\w*|personali[sz]ed|engrav\w*|made to order|bespoke|own design)\b/i, reason: "A custom or personalised order", next: "Discuss feasibility, cost and timing personally", priority: "medium" },
  { category: "wholesale", pattern: /\b(wholesale|bulk|resell\w*|distributor|stockist|moq)\b/i, reason: "A wholesale enquiry", next: "Wholesale prices and the catalogue go only to approved buyers: review the buyer first", priority: "medium" },
];

/** Claims no one has approved. An approved FAQ on the same topic may answer these; nothing else may. */
export const CLAIM_WORDS = /\b(anti[- ]?tarnish|tarnish\w*|waterproof|water[- ]?resistant|rust\w*|fade\w*|colou?r (change|fade)|long[- ]?lasting|durab\w*|genuine|real (gold|silver)|925|pure)\b/i;

export type Decision =
  | { mode: "auto"; basis: "faq" | "catalogue"; reply: string; faqId: string | null; productIds: string[]; language: Language }
  | { mode: "escalate"; category: EscalationCategory; reason: string; nextAction: string; priority: "high" | "medium"; owner: typeof ESCALATION_OWNER };

export type Language = "en" | "hinglish";

const HINGLISH = /\b(kya|hai|hain|chahiye|kitna|kitne|kaise|dikhao|dikha|bhai|didi|mujhe|aap|aapke|nahi|karo|batao|bataiye|milega|milegi|wali|wala|ke liye|kaun)\b/gi;
/** Hinglish only when at least two Hindi words in Roman script appear: a single stray word is not enough. */
export function detectLanguage(text: string): Language { return (text.match(HINGLISH)?.length ?? 0) >= 2 ? "hinglish" : "en"; }

const HINGLISH_PHRASES: [string, string][] = [
  ["Thank you for your message.", "Aapke message ke liye dhanyavaad."],
  ["This piece may suit what you are looking for:", "Ye piece aapko pasand aa sakta hai:"],
  ["These pieces may suit what you are looking for:", "Ye pieces aapko pasand aa sakte hain:"],
  ["Would you like more details on any of these?", "Kya aap inmein se kisi ke baare mein aur jaanna chahenge?"],
];
export function localise(text: string, language: Language): string {
  return language === "hinglish" ? HINGLISH_PHRASES.reduce((t, [en, hi]) => t.split(en).join(hi), text) : text;
}

const esc = (category: EscalationCategory, reason: string, nextAction: string, priority: "high" | "medium" = "medium"): Decision => ({ mode: "escalate", category, reason, nextAction, priority, owner: ESCALATION_OWNER });

const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
export function matchFaq(text: string, faqs: readonly ApprovedFaq[]): ApprovedFaq | null {
  const w = new Set(words(text));
  const scored = faqs.map((f) => ({ f, hits: f.keywords.filter((k) => words(k).every((x) => w.has(x))).length })).filter((x) => x.hits > 0).sort((a, b) => b.hits - a.hits);
  return scored[0]?.f ?? null;
}

export interface PolicyInput { text: string; products: readonly Product[]; faqs?: readonly ApprovedFaq[]; lastInboundAt: Date; now: Date }

export function decide(i: PolicyInput): Decision {
  const text = i.text.trim();
  if (!text) return esc("empty", "The message is empty or has no text", "Open the conversation in Instagram and reply personally");
  for (const h of HARD) if (h.pattern.test(text)) return esc(h.category, h.reason, h.next, h.priority);

  const faq = matchFaq(text, i.faqs ?? []);
  if (!faq && CLAIM_WORDS.test(text)) return esc("unapproved_claim", "Asks about a material or durability claim that has not been approved", "Reply only with what the owner has confirmed");
  const analysis = analyseEnquiry(text);
  if (!faq) {
    if (analysis.context.needsHuman) return esc("uncertain", analysis.context.humanReason ?? "This needs a person", "Reply personally");
    if (analysis.context.scenario === "purchase_intent") return esc("purchase_intent", "The customer wants to buy: the order must be recorded in Tally first", "Confirm the piece, then record the order in Tally; a WhatsApp or Instagram message is not an order", "medium");
    if (analysis.context.intent === "price_enquiry" || analysis.context.intent === "availability_enquiry") return esc("price_or_stock", "A price or stock question: Tally is the source of truth and none is stated automatically", "Check Tally, then reply with the confirmed figure");
  }
  if (i.now.getTime() - i.lastInboundAt.getTime() > MESSAGING_WINDOW_HOURS * 3_600_000) {
    return esc("outside_messaging_window", `The customer's last message is more than ${MESSAGING_WINDOW_HOURS} hours old, outside Meta's standard messaging window`, "Reply personally within Meta's human-agent rules, or wait for the customer to write again");
  }
  const language = detectLanguage(text);

  if (faq) {
    const reply = localise(faq.answer, language);
    if (replyViolations(reply).length) return esc("unsupported_claim_in_reply", `The approved FAQ “${faq.topic}” contains wording the claim guard refuses`, "Fix or re-approve that FAQ before it can be used");
    return { mode: "auto", basis: "faq", reply, faqId: faq.id, productIds: [], language };
  }

  const recs: ProductRecommendation[] = recommendProducts(text, [...i.products]).filter((r) => r.status === "active" || r.status === "low_stock");
  if (!recs.length) return esc("uncertain", "No verified catalogue product matches this message", "Ask which piece they mean, or reply personally");
  const { body } = templateReply({ ...analysis.context, needsHuman: false }, recs);
  if (replyViolations(body).length) return esc("unsupported_claim_in_reply", "The catalogue wording for the matching product contains a claim that has not been approved", "Reply personally, and fix the product description");
  return { mode: "auto", basis: "catalogue", reply: localise(body, language), faqId: null, productIds: recs.map((r) => r.productId), language };
}
