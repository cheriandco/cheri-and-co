/** Automatic replies never state a price, stock level, link, size or unapproved claim, and every sensitive category escalates to Ayush. */
import { describe, expect, it } from "vitest";
import { decide } from "@/lib/b2c-auto/policy";
import type { Product } from "@/types";

const P: Product = { id: "p1", name: "Pearl hoop earrings", sku: "EAR-1", category: "Earrings", price: 1499, stock: 7, channels: [], status: "active", description: "Small pearl hoops. Waterproof and anti-tarnish, 2.5 cm wide, https://shop.example/p1" };
const now = new Date("2026-12-03T10:00:00Z");
const run = (text: string, faqs: Parameters<typeof decide>[0]["faqs"] = []) => decide({ text, products: [P], faqs, lastInboundAt: now, now });

describe("what an automatic catalogue reply may contain", () => {
  it("a product description that makes a claim, a size or a link is never repeated automatically", () => {
    const d = run("Do you have pearl earrings?");
    if (d.mode === "auto") expect(d.reply).not.toMatch(/waterproof|anti-?tarnish|hypoallergenic|skin[- ]safe|2\.5\s*cm|https?:|₹|1499|\bin stock\b|\b7\b/i);
    else expect(d.category).toMatch(/unsupported_claim_in_reply|uncertain/);
  });
  it("price and stock questions escalate and never answer from the catalogue", () => {
    for (const t of ["How much are the pearl hoop earrings?", "Is the pearl hoop earrings in stock?", "price of pearl earrings"]) {
      const d = run(t);
      expect(d.mode, t).toBe("escalate");
    }
  });
});

describe("sensitive enquiries always escalate", () => {
  const cases: [string, string][] = [
    ["I want a refund for my order", "refund"], ["My earrings arrived damaged", "damaged"], ["I paid but my order is not confirmed", "payment"],
    ["I got a rash, is it skin safe?", "skin"], ["Can I get a discount?", "discount"], ["Do you do wholesale for my shop?", "wholesale"],
    ["Can you make a custom design for me?", "custom"], ["I will take legal action", "legal"], ["This is a terrible experience, I want to complain", "complaint"],
    ["Are these waterproof and anti tarnish?", "claim"],
  ];
  for (const [text, label] of cases) it(`${label}: "${text}"`, () => expect(run(text).mode).toBe("escalate"));
  it("an empty message escalates", () => expect(run("   ").mode).toBe("escalate"));
  it("an escalation always names Ayush and a next action", () => {
    const d = run("I want a refund");
    expect(d.mode === "escalate" && d.owner === "Ayush" && d.nextAction.length > 5).toBe(true);
  });
});

describe("no catalogue, no answer", () => {
  it("with no products or no match it escalates as uncertain instead of inventing", () => {
    expect(decide({ text: "Do you have pearl earrings?", products: [], lastInboundAt: now, now }).mode).toBe("escalate");
    expect(run("Do you have a unicorn necklace?").mode).toBe("escalate");
  });
  it("a draft or out-of-stock product is not recommended", () => {
    for (const status of ["draft", "out_of_stock", "inactive"] as const) {
      const d = decide({ text: "Do you have pearl earrings?", products: [{ ...P, status } as unknown as Product], lastInboundAt: now, now });
      expect(d.mode, status).toBe("escalate");
    }
  });
});
