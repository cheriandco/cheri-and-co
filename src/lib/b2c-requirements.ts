/** What the customer's own words say, read at view time. Pure: no database, no network, no AI. Nothing here is stored: it is recomputed from the customer's
 *  messages each time, with the same closed-vocabulary rules the reply drafting uses, so what is shown can never drift from what is drafted from.
 *  A requirement the customer did not state is reported as missing; it is never guessed or filled in. */
import { normalise } from "@/lib/b2c-agent/intent";
import { CATEGORY, OCCASION, STYLE } from "@/lib/b2c-agent/preferences";
import { analyseEnquiry } from "@/lib/b2c-live/recommend";
import type { EnquiryScenario } from "@/types/enquiry";

export interface Requirement { key: "category" | "style" | "occasion" | "budget"; label: string; value: string | null }

export interface EnquiryReading {
  scenario: EnquiryScenario;
  /** True only when the customer's wording says they are ready to buy. Not a score, not a prediction. */
  purchaseIntent: boolean;
  intentLabel: string;
  requirements: Requirement[];
  /** Labels of the requirements the customer has not stated. */
  missing: string[];
}

export const SCENARIO_LABELS: Record<EnquiryScenario, string> = {
  product_enquiry: "Product enquiry",
  comparison: "Comparing products",
  purchase_intent: "Ready to buy",
  general: "General question",
  needs_human: "Needs a person",
};

const inr = (n: number) => `₹${n.toLocaleString("en-IN")}`;

export function budgetText(min: number | null, max: number | null): string | null {
  if (min != null && max != null) return min === max ? inr(max) : `${inr(min)} to ${inr(max)}`;
  if (max != null) return `up to ${inr(max)}`;
  if (min != null) return `from ${inr(min)}`;
  return null;
}

export function readEnquiry(customerText: string): EnquiryReading {
  const a = analyseEnquiry(customerText);
  const norm = normalise(customerText);
  const category = CATEGORY.find(([, re]) => re.test(norm))?.[0] ?? null;
  const style = STYLE.find(([, re]) => re.test(norm))?.[0] ?? null;
  const occasion = OCCASION.find(([, re]) => re.test(norm))?.[0] ?? null;
  const requirements: Requirement[] = [
    { key: "category", label: "Type of jewellery", value: category },
    { key: "style", label: "Style", value: style },
    { key: "occasion", label: "Occasion", value: occasion },
    { key: "budget", label: "Budget", value: budgetText(a.budgetMin, a.budgetMax) },
  ];
  return {
    scenario: a.context.scenario,
    purchaseIntent: a.context.scenario === "purchase_intent",
    intentLabel: SCENARIO_LABELS[a.context.scenario],
    requirements,
    missing: requirements.filter((r) => r.value === null).map((r) => r.label),
  };
}

/** The customer's side of a conversation, the same text the drafting reads. */
export const customerText = (messages: { direction: string; body: string }[]): string =>
  messages.filter((m) => m.direction === "inbound").map((m) => m.body).join("\n");
