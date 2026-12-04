/** B2C automatic routine replies. Fictional catalogue and FAQs, a simulated Instagram sender, nothing sent anywhere. */
import { describe, expect, it } from "vitest";
import { decide, detectLanguage, ESCALATION_OWNER, matchFaq, type ApprovedFaq } from "@/lib/b2c-auto/policy";
import { handleInstagramMessage } from "@/lib/b2c-auto/handle";
import { instagramSender, LiveSendingNotConnected, SimulatedInstagramSender, SIMULATED_LABEL } from "@/lib/b2c-auto/sender";
import type { Product } from "@/types";

const prod = (o: Partial<Product>): Product => ({ id: "p", name: "Item", sku: "X-1", category: "Earrings", price: 1000, stock: 10, channels: [], status: "active", description: null, ...o });
const CATALOGUE: Product[] = [
  prod({ id: "p1", name: "Pearl hoop earrings", sku: "EAR-001", category: "Earrings", description: "Small pearl hoops. Comes in a gift box." }),
  prod({ id: "p2", name: "Minimal band ring", sku: "RNG-001", category: "Rings", description: "A thin everyday band." }),
  prod({ id: "p3", name: "Old pearl studs", sku: "EAR-009", category: "Earrings", status: "archived" }),
];
const FAQS: ApprovedFaq[] = [
  { id: "f1", topic: "Gift packaging", keywords: ["gift box", "packaging"], answer: "Every order comes in a Cheri & Co. gift pouch. Thank you for your message.", approvedBy: "Ayush" },
  { id: "f2", topic: "Tarnish care", keywords: ["tarnish"], answer: "Please keep jewellery dry and store it in the pouch it came in.", approvedBy: "Ayush" },
  { id: "f3", topic: "Bad FAQ", keywords: ["shipping"], answer: "We offer free shipping on every order.", approvedBy: "Ayush" },
];
const NOW = new Date("2026-12-03T10:00:00Z");
const fresh = new Date("2026-12-03T09:00:00Z");
const run = (text: string, extra: Partial<Parameters<typeof decide>[0]> = {}) => decide({ text, products: CATALOGUE, faqs: FAQS, lastInboundAt: fresh, now: NOW, ...extra });

describe("routine messages are answered automatically, from approved information only", () => {
  it("a product question is answered from verified catalogue records and names no price, stock or claim", () => {
    const d = run("Do you have pearl earrings?");
    expect(d).toMatchObject({ mode: "auto", basis: "catalogue", productIds: ["p1"] });
    if (d.mode === "auto") { expect(d.reply).toContain("Pearl hoop earrings"); expect(d.reply).not.toMatch(/₹|\brs\b|\d{3,}|in stock|only \d+ left/i); }
  });
  it("an approved FAQ answers its topic", () => {
    expect(run("What packaging do you use?")).toMatchObject({ mode: "auto", basis: "faq", faqId: "f1" });
  });
  it("an approved FAQ may answer an otherwise unapproved claim question (tarnish), because the owner approved that wording", () => {
    expect(run("Will it tarnish?")).toMatchObject({ mode: "auto", basis: "faq", faqId: "f2" });
  });
  it("replies in Hinglish when the customer writes Hinglish, otherwise English", () => {
    expect(detectLanguage("mujhe pearl earrings chahiye kya")).toBe("hinglish");
    expect(detectLanguage("do you have pearl earrings")).toBe("en");
    const d = run("kya aapke paas pearl earrings hai");
    expect(d.mode === "auto" && d.language).toBe("hinglish");
    expect(d.mode === "auto" && d.reply).toMatch(/dhanyavaad/);
  });
  it("archived products are never recommended", () => {
    const d = run("pearl studs");
    expect(d.mode === "auto" ? d.productIds : []).not.toContain("p3");
  });
});

describe("mandatory escalation to Ayush", () => {
  const cases: [string, string][] = [
    ["My earrings arrived broken", "damaged_or_wrong"], ["I want a refund", "refund_or_replacement"], ["I am not happy with the quality", "complaint"],
    ["Where is my order? I already paid", "payment_or_order_status"], ["Is this safe for sensitive skin? I have nickel allergy", "allergy_or_safety"],
    ["Is it waterproof?", "unapproved_claim"], ["Can you give a discount?", "discount_or_negotiation"], ["Can I get a custom engraved pendant?", "custom_order"],
    ["I want wholesale rates for my shop", "wholesale"], ["This is a scam, worst shop!!!", "angry_or_abusive"], ["Please send a GST invoice", "legal_invoice_gst"],
    ["What is the price of the pearl earrings?", "price_or_stock"], ["Is the minimal ring in stock?", "price_or_stock"], ["I want to buy the band ring", "purchase_intent"],
    ["asdf qwerty", "uncertain"], ["", "empty"],
  ];
  it.each(cases)("%s → %s", (text, category) => {
    const d = run(text);
    expect(d).toMatchObject({ mode: "escalate", category, owner: ESCALATION_OWNER });
    if (d.mode === "escalate") { expect(d.reason.length).toBeGreaterThan(5); expect(d.nextAction.length).toBeGreaterThan(5); }
  });
  it("a hard category beats a matching FAQ: a complaint about packaging is still a complaint", () => {
    expect(run("I am not happy with the packaging")).toMatchObject({ mode: "escalate", category: "complaint" });
  });
  it("an approved FAQ that breaks the claim guard is never sent", () => {
    expect(run("what about shipping?")).toMatchObject({ mode: "escalate", category: "unsupported_claim_in_reply" });
  });
  it("outside the 24-hour messaging window nothing is sent automatically", () => {
    const old = new Date(NOW.getTime() - 25 * 3_600_000);
    expect(run("Do you have pearl earrings?", { lastInboundAt: old })).toMatchObject({ mode: "escalate", category: "outside_messaging_window" });
    expect(run("Do you have pearl earrings?", { lastInboundAt: new Date(NOW.getTime() - 23 * 3_600_000) }).mode).toBe("auto");
  });
  it("an empty catalogue and an empty FAQ list mean escalation, never an invented answer", () => {
    expect(run("Do you have pearl earrings?", { products: [], faqs: [] })).toMatchObject({ mode: "escalate", category: "uncertain" });
  });
  it("matchFaq needs every word of a keyword", () => {
    expect(matchFaq("a box please", FAQS)).toBeNull();
    expect(matchFaq("a gift box please", FAQS)?.id).toBe("f1");
  });
});

describe("pipeline with the simulated Instagram sender", () => {
  it("an eligible message is auto-replied, recorded as SIMULATED, and never marked delivered", async () => {
    const sender = new SimulatedInstagramSender();
    const o = await handleInstagramMessage({ handle: "@asha.test", text: "Do you have pearl earrings?", receivedAt: fresh }, { products: CATALOGUE, faqs: FAQS, sender, now: NOW });
    expect(o.handled).toBe("auto_replied");
    if (o.handled === "auto_replied") {
      expect(o.send).toMatchObject({ simulated: true, delivered: false, label: SIMULATED_LABEL });
      expect(o.steps.join(" ")).toMatch(/SIMULATED/);
      expect(o.steps.join(" ")).not.toMatch(/Sent through Instagram/);
    }
    expect(sender.sent).toHaveLength(1);
  });
  it("an escalation sends nothing and records the reason and next action", async () => {
    const sender = new SimulatedInstagramSender();
    const o = await handleInstagramMessage({ handle: "@x", text: "I want a refund", receivedAt: fresh }, { products: CATALOGUE, sender, now: NOW });
    expect(o.handled).toBe("escalated");
    expect(sender.sent).toEqual([]);
    expect(o.steps.join(" ")).toMatch(/Escalated to Ayush/);
  });
  it("live sending is refused, never silently simulated", () => {
    expect(() => instagramSender({ INSTAGRAM_LIVE_SENDING: "true" })).toThrow(LiveSendingNotConnected);
    expect(instagramSender({})).toBeInstanceOf(SimulatedInstagramSender);
  });
  it("is deterministic and does not change the catalogue", async () => {
    const before = JSON.stringify(CATALOGUE);
    const a = run("Do you have pearl earrings?"), b = run("Do you have pearl earrings?");
    expect(a).toEqual(b);
    expect(JSON.stringify(CATALOGUE)).toBe(before);
  });
});
