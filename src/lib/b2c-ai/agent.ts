/** The B2C Sales Agent's AI-assisted draft. Server-side only; takes its dependencies as arguments so tests inject a fake transport. No database, no network of its own.
 *
 *  Flow: (1) deterministic screen: a sensitive message gets a holding reply and a reason, and the AI is not called; (2) pick the approved products and FAQs;
 *  (3) reserve a call against the spend and rate limits; (4) one structured OpenAI call; (5) validate the answer; (6) check it against the business rules
 *  (claim guard, personal data, escalation rules). Anything that fails returns a typed failure and nothing is saved: the caller offers the template fallback.
 *  The result is only a DRAFT. Nothing here sends a message. */
import { callStructured, describeAiError } from "@/lib/ai/client";
import { unavailableReason } from "@/lib/ai/config";
import type { AiDeps } from "@/lib/ai/deps";
import { describeRefusal, reserveAiCall } from "@/lib/ai/limits";
import { containsPersonalData } from "@/lib/ai/redact";
import { SIGN_OFF, replyViolations } from "@/lib/b2c-live/reply";
import type { Product } from "@/types";
import { REPLY_INTENTS, type AiAnalysis, type AiGrounding, type Faq, type ReplyIntent } from "@/types/enquiry";
import { selectKnowledge, hasMatchingFaq, type Knowledge } from "./knowledge";
import { B2C_AI_INSTRUCTIONS, B2C_AI_PROMPT_VERSION, B2C_AI_SCHEMA, B2C_AI_SCHEMA_NAME, buildB2cAiInput, refOf } from "./prompt";
import { holdingFor, screenEnquiry } from "./screen";

export type AnalysisCore = Omit<AiAnalysis, "messageId" | "createdAt">;
export interface AiDraft { reply: string; analysis: AnalysisCore; usedAi: boolean; note: string }

export type AiFailureCode = "disabled" | "not_configured" | "rate_limited" | "limit_reached" | "unavailable" | "bad_output" | "policy_violation";
export type AiDraftResult = { ok: true; draft: AiDraft } | { ok: false; code: AiFailureCode; message: string };

export interface AiDraftInput { text: string; products: readonly Product[]; faqs: readonly Faq[]; pinnedProductId?: string | null }

/** Intents a person always handles, whatever the model says. */
const ALWAYS_PERSON: ReadonlySet<ReplyIntent> = new Set(["order_enquiry", "return_refund_replacement", "complaint", "discount_request", "bulk_wholesale", "customisation_request", "influencer_collaboration", "unclear"]);

const REASON: Partial<Record<ReplyIntent, string>> = {
  order_enquiry: "An order, payment or invoice question: check Tally before replying",
  return_refund_replacement: "A return, refund or replacement request: decide personally",
  complaint: "A complaint: reply personally",
  discount_request: "A discount request: no discount is promised automatically",
  bulk_wholesale: "A bulk or wholesale enquiry: wholesale terms go only to approved buyers",
  customisation_request: "A custom or personalised order: discuss feasibility, cost and timing personally",
  influencer_collaboration: "A collaboration or influencer request: decide personally",
  unclear: "The intent is unclear: read the message and reply personally",
  price_enquiry: "A price question: no approved price can be stated; confirm it from Tally",
  availability_enquiry: "An availability question: stock lives in Tally; confirm it before replying",
  material_enquiry: "A material question the approved records do not answer: confirm it before replying",
  claims_safety_enquiry: "A claim or skin-safety question no approved FAQ answers: reply only with confirmed information",
};

const strings = (v: unknown, max: number, each: number): string[] | null => {
  if (!Array.isArray(v) || v.length > max) return null;
  const out: string[] = [];
  for (const x of v) { if (typeof x !== "string") return null; const t = x.replace(/\s+/g, " ").trim(); if (t) out.push(t.slice(0, each)); }
  return out;
};

interface Parsed { intent: ReplyIntent; reply: string; escalate: boolean; reason: string | null; missing: string[]; confirm: string[]; grounding: { kind: "product" | "faq"; ref: string }[] }

/** The model's JSON, checked field by field. null = unusable (nothing is repaired or guessed). */
export function parseAiOutput(raw: unknown): Parsed | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.intent !== "string" || !(REPLY_INTENTS as readonly string[]).includes(o.intent)) return null;
  if (typeof o.reply !== "string" || typeof o.escalate !== "boolean") return null;
  const reply = o.reply.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
  if (reply.length < 20 || reply.length > 900) return null;
  const missing = strings(o.missing_information, 6, 200), confirm = strings(o.owner_confirmation, 6, 200);
  if (!missing || !confirm) return null;
  if (o.escalation_reason !== null && typeof o.escalation_reason !== "string") return null;
  if (!Array.isArray(o.grounding) || o.grounding.length > 12) return null;
  const grounding: Parsed["grounding"] = [];
  for (const g of o.grounding) {
    if (!g || typeof g !== "object") return null;
    const { kind, ref } = g as Record<string, unknown>;
    if ((kind !== "product" && kind !== "faq") || typeof ref !== "string") return null;
    grounding.push({ kind, ref });
  }
  return { intent: o.intent as ReplyIntent, reply, escalate: o.escalate, reason: typeof o.escalation_reason === "string" ? o.escalation_reason.trim().slice(0, 300) || null : null, missing, confirm, grounding };
}

/** Maps the model's refs back to real record ids. A ref that was not offered means the model cited something it was not given: unusable. */
function resolveGrounding(p: Parsed, k: Knowledge): AiGrounding[] | null {
  const out: AiGrounding[] = [];
  for (const g of p.grounding) {
    const i = Number(g.ref.slice(1)) - 1;
    const list = g.kind === "product" ? k.products : k.faqs;
    if (g.ref !== refOf(g.kind, i) || !Number.isInteger(i) || i < 0 || i >= list.length) return null;
    const id = list[i].id;
    if (!out.some((x) => x.kind === g.kind && x.id === id)) out.push({ kind: g.kind, id });
  }
  return out;
}

/** Exactly one sign-off, on its own line after a blank line. */
const withSignOff = (reply: string) => { const t = reply.trimEnd(); return `${(t.endsWith(SIGN_OFF) ? t.slice(0, -SIGN_OFF.length) : t).trimEnd()}\n\n${SIGN_OFF}`; };

/** Business rules applied to a validated answer. Returns the final analysis, or a failure when the wording itself is not allowed. */
export function applyPolicy(p: Parsed, grounding: AiGrounding[]): { ok: true; reply: string; analysis: AnalysisCore } | { ok: false; code: "policy_violation"; message: string } {
  const reply = withSignOff(p.reply);
  if (replyViolations(reply).length) return { ok: false, code: "policy_violation", message: "The AI wrote wording that needs client-approved claims (a price, offer, material or similar), so the draft was discarded." };
  if (containsPersonalData(reply)) return { ok: false, code: "policy_violation", message: "The AI draft contained contact details or a link, so it was discarded." };

  const hasFaq = grounding.some((g) => g.kind === "faq");
  let escalate = p.escalate;
  let reason = p.reason;
  const missing = [...p.missing];
  const needPerson = (why: string, gap: string) => { escalate = true; reason = reason ?? why; if (!missing.length) missing.push(gap); };
  if (ALWAYS_PERSON.has(p.intent)) { escalate = true; reason = reason ?? REASON[p.intent] ?? null; }
  // Price and stock are never stated (Tally owns them) and a safety or durability claim needs an approved FAQ; a material question may rest on an approved product record.
  else if ((p.intent === "price_enquiry" || p.intent === "availability_enquiry" || p.intent === "claims_safety_enquiry") && !hasFaq) needPerson(REASON[p.intent] ?? "Confirmation is needed", "Confirmed information from the owner");
  else if (p.intent === "material_enquiry" && grounding.length === 0) needPerson(REASON.material_enquiry ?? "Confirmation is needed", "The material of the piece, confirmed by the owner");
  else if (p.intent === "product_enquiry" && grounding.length === 0) needPerson("No approved product record matches this enquiry", "A matching approved product");
  if (escalate && !reason) reason = "A person should review this before replying";
  if (!escalate) reason = null;
  return { ok: true, reply, analysis: { intent: p.intent, escalate, escalationReason: reason, missingInformation: missing, ownerConfirmation: p.confirm, grounding, generator: "ai", model: null, promptVersion: B2C_AI_PROMPT_VERSION } };
}

const fail = (code: AiFailureCode, message: string): AiDraftResult => ({ ok: false, code, message });

export async function generateAiDraft(input: AiDraftInput, deps: AiDeps | null): Promise<AiDraftResult> {
  const faqMatch = hasMatchingFaq(input.text, input.faqs);
  const screened = screenEnquiry(input.text, faqMatch);
  if (screened) {
    return { ok: true, draft: { reply: holdingFor(screened.intent), usedAi: false, note: "A person must handle this kind of message, so the AI was not used and a holding reply was drafted.",
      analysis: { intent: screened.intent, escalate: true, escalationReason: screened.reason, missingInformation: [], ownerConfirmation: [], grounding: [], generator: "template", model: null, promptVersion: null } } };
  }

  if (!deps) return fail("disabled", "AI drafting is not available for this organisation.");
  const off = unavailableReason(deps.config);
  if (off === "disabled") return fail("disabled", "AI drafting is switched off on the server.");
  if (off === "pricing_not_configured") return fail("not_configured", "AI drafting is not fully configured: the usage limits need prices.");
  if (!deps.transport) return fail("not_configured", "AI drafting is switched on but no OpenAI key is configured on the server.");

  const knowledge = selectKnowledge(input.text, input.products, input.faqs, input.pinnedProductId);
  const { input: body } = buildB2cAiInput(input.text, knowledge);
  const reserved = await reserveAiCall({ ledger: deps.ledger, config: deps.config, limiter: deps.limiter, userKey: deps.userKey, agent: "b2c", inputChars: B2C_AI_INSTRUCTIONS.length + body.length, now: deps.now?.() });
  if (!reserved.ok) return fail(reserved.reason === "rate_limited" ? "rate_limited" : "limit_reached", `${describeRefusal(reserved.reason)}.`);

  const result = await callStructured<Parsed>({ transport: deps.transport, config: deps.config, instructions: B2C_AI_INSTRUCTIONS, input: body, schemaName: B2C_AI_SCHEMA_NAME, schema: B2C_AI_SCHEMA, validate: parseAiOutput });
  if (!result.ok) {
    if (result.code === "http_error" && result.status === 429) return fail("rate_limited", "The AI service is busy right now (rate limit). Try again in a minute, or use the template draft.");
    const usable = result.code === "refused" || result.code === "incomplete" || result.code === "bad_output" || result.code === "invalid_output";
    return fail(usable ? "bad_output" : "unavailable", `The AI draft could not be made: ${describeAiError(result.code)}. You can try again or use the template draft.`);
  }
  const grounding = resolveGrounding(result.data, knowledge);
  if (!grounding) return fail("bad_output", "The AI draft could not be made: the AI response could not be used. You can try again or use the template draft.");
  const checked = applyPolicy(result.data, grounding);
  if (!checked.ok) return fail(checked.code, checked.message);
  return { ok: true, draft: { reply: checked.reply, usedAi: true, analysis: { ...checked.analysis, model: result.model },
    note: "Written by AI from your approved products and FAQs only. Check every line before sending it for approval; nothing is sent." } };
}
