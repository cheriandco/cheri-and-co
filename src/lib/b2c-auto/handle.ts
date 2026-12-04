/** One Instagram message through the whole routine-reply pipeline: receive → decide → (auto) generate, validate and send, or (escalate) record why and what next.
 *  Pure apart from the injected sender. The result is the record that goes into the CRM. Nothing here talks to a database or to Instagram. */
import { decide, type ApprovedFaq, type Decision } from "./policy";
import type { InstagramSender, SendResult } from "./sender";
import type { Product } from "@/types";

export interface InboundInstagram { handle: string; text: string; receivedAt: Date }

export type HandleOutcome =
  | { handled: "auto_replied"; decision: Extract<Decision, { mode: "auto" }>; send: SendResult; steps: string[] }
  | { handled: "escalated"; decision: Extract<Decision, { mode: "escalate" }>; steps: string[] };

export async function handleInstagramMessage(
  msg: InboundInstagram, ctx: { products: readonly Product[]; faqs?: readonly ApprovedFaq[]; sender: InstagramSender; now: Date },
): Promise<HandleOutcome> {
  const steps = ["Received the message"];
  const decision = decide({ text: msg.text, products: ctx.products, faqs: ctx.faqs, lastInboundAt: msg.receivedAt, now: ctx.now });
  if (decision.mode === "escalate") {
    steps.push(`Needs a person: ${decision.reason}`, `Escalated to ${decision.owner}. Next: ${decision.nextAction}`);
    return { handled: "escalated", decision, steps };
  }
  steps.push(decision.basis === "faq" ? "Matched an approved FAQ" : "Matched verified catalogue products", "The reply passed the claim guard", "Messaging window is open");
  const send = await ctx.sender.send(msg.handle, decision.reply, ctx.now);
  steps.push(send.simulated ? `${send.label}` : "Sent through Instagram");
  return { handled: "auto_replied", decision, send, steps };
}
