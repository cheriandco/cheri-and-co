/** Simulated Instagram conversations (development only: refused in production, fake test handles only, every record marked "[SIMULATED]" / "TEST ·"). Nothing is sent to Instagram: the sender is the SIMULATED one and every record says so.
 *  An escalated message becomes a normal enquiry (customer found or created by Instagram handle) plus a follow-up for Ayush that carries the reason.
 *  An automatically answered message becomes an enquiry whose first reply is stored as "auto_replied" (migration 20261123, local only): no approval record,
 *  delivery "simulated". If that migration is not applied the message is only logged, and the result says so. */
export const AUTO_POLICY_VERSION = "auto-reply-2026-12-a";
import { isLiveOrg } from "@/lib/auth/access";
import { handleInstagramMessage, type HandleOutcome } from "@/lib/b2c-auto/handle";
import { ESCALATION_OWNER } from "@/lib/b2c-auto/policy";
import { SimulatorRefused, assertSimulatorAllowed, isTestHandle, markSimulatedCustomer, markSimulatedMessage } from "@/lib/b2c-auto/simulator-guard";
import { instagramSender } from "@/lib/b2c-auto/sender";
import { liveLog } from "./live";
import { createEnquiry, createFollowUp, recordAutoReply } from "./b2c-live";
import { getProducts } from "./index";

export interface SimulateInput { handle: string; name?: string; text: string }
export interface SimulateResult {
  outcome: HandleOutcome;
  enquiryId: string | null;
  recorded: string;
}

const clean = (s: string, n: number) => s.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);

/** null when the organisation is not live. */
export async function simulateInstagramMessage(input: SimulateInput): Promise<SimulateResult | null | { error: string; status: 400 | 403 | 409 }> {
  if (!(await isLiveOrg())) return null;
  try { assertSimulatorAllowed({ NODE_ENV: process.env.NODE_ENV }); } catch (e) { if (e instanceof SimulatorRefused) return { error: e.message, status: 403 }; throw e; }
  const handle = clean(input.handle, 60).replace(/^@?/, "@");
  const text = clean(input.text, 2000);
  if (handle.length < 2 || !/^@[\w.]+$/.test(handle)) return { error: "Enter an Instagram handle such as @asha.test.", status: 400 };
  if (!isTestHandle(handle)) return { error: "Use an obviously fake test handle such as @asha.test, so a real customer is never matched.", status: 400 };
  const now = new Date();
  const outcome = await handleInstagramMessage({ handle, text, receivedAt: now }, { products: await getProducts(), faqs: [], sender: instagramSender({}), now });
  const customer = { name: markSimulatedCustomer(clean(input.name ?? "", 90) || handle), email: null, phone: null, instagram: handle, city: null };
  if (outcome.handled === "auto_replied") {
    const d = outcome.decision;
    const basis = d.basis === "faq" ? "approved FAQ" : "catalogue";
    const logged = await createEnquiry({ source: "instagram", customerId: null, customer, productId: null, message: markSimulatedMessage(text || "(no text)") });
    if (!logged.ok) return { error: logged.error, status: 409 };
    const stored = await recordAutoReply(logged.enquiry.id, { body: d.reply, basis: d.basis, productId: d.productIds[0] ?? null, policyVersion: AUTO_POLICY_VERSION });
    await liveLog({ agent: "b2c", action: `SIMULATED automatic reply to ${handle} (${basis}). Not sent through Instagram.` });
    return { outcome, enquiryId: logged.enquiry.id, recorded: stored.ok ? "Stored as a simulated automatic reply on the enquiry. No approval was created." : `Enquiry created, but the automatic reply could not be stored: ${stored.error}` };
  }
  const made = await createEnquiry({ source: "instagram", customerId: null, customer, productId: null, message: markSimulatedMessage(text || "(no text)") });
  if (!made.ok) return { error: made.error, status: 409 };
  const d = outcome.decision;
  const due = now.toISOString().slice(0, 10);
  const fu = await createFollowUp(made.enquiry.id, { dueDate: due, reason: clean(`${ESCALATION_OWNER}: ${d.reason}. Next: ${d.nextAction}`, 140), assigneeId: null, priority: d.priority });
  await liveLog({ agent: "b2c", action: `Escalated to ${ESCALATION_OWNER}: ${d.reason}` });
  return { outcome, enquiryId: made.enquiry.id, recorded: fu.ok ? "Enquiry and follow-up created for Ayush." : `Enquiry created. The follow-up could not be created: ${fu.error}` };
}
