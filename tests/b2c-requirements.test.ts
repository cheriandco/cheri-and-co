import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { budgetText, customerText, readEnquiry } from "@/lib/b2c-requirements";
import { EnquiryReadingPanel, PurchaseIntentBadge } from "@/components/enquiry-reading";

const value = (text: string, key: string) => readEnquiry(text).requirements.find((r) => r.key === key)!.value;

describe("readEnquiry: purchase intent", () => {
  it("is true only when the customer's wording says they are ready to buy", () => {
    expect(readEnquiry("I'll take the pearl hoop earrings, how do I pay?").purchaseIntent).toBe(true);
    expect(readEnquiry("I want to buy a ring").intentLabel).toBe("Ready to buy");
  });
  it("is false for a plain product question, a comparison, a general message and an empty text", () => {
    for (const t of ["Do you have pearl necklaces?", "Compare the two rings", "Hello", ""]) expect(readEnquiry(t).purchaseIntent).toBe(false);
  });
  it("a complaint or order-status message needs a person, never reads as ready to buy", () => {
    const r = readEnquiry("My order arrived broken, I want to buy a replacement");
    expect(r.purchaseIntent).toBe(false);
    expect(r.intentLabel).toBe("Needs a person");
  });
});

describe("readEnquiry: buyer requirements", () => {
  it("extracts what was stated and marks the rest as missing", () => {
    const r = readEnquiry("Looking for minimal earrings for a gift under 2000");
    expect(value("Looking for minimal earrings for a gift under 2000", "category")).toBe("earrings");
    expect(value("Looking for minimal earrings for a gift under 2000", "style")).toBe("minimal");
    expect(value("Looking for minimal earrings for a gift under 2000", "occasion")).toBe("gift");
    expect(value("Looking for minimal earrings for a gift under 2000", "budget")).toBe("up to ₹2,000");
    expect(r.missing).toEqual([]);
  });
  it("never invents a requirement: unstated ones are null and listed as missing", () => {
    const r = readEnquiry("Do you have rings?");
    expect(r.requirements.map((x) => x.value)).toEqual(["ring", null, null, null]);
    expect(r.missing).toEqual(["Style", "Occasion", "Budget"]);
  });
  it("an empty text has nothing stated", () => {
    expect(readEnquiry("").missing).toHaveLength(4);
  });
  it("budget wording", () => {
    expect(budgetText(null, 2000)).toBe("up to ₹2,000");
    expect(budgetText(1000, null)).toBe("from ₹1,000");
    expect(budgetText(1000, 3000)).toBe("₹1,000 to ₹3,000");
    expect(budgetText(null, null)).toBeNull();
  });
});

describe("customerText", () => {
  it("joins only the customer's own messages, never a draft", () => {
    expect(customerText([{ direction: "inbound", body: "a" }, { direction: "outbound", body: "I'll take it, how do I pay" }, { direction: "inbound", body: "b" }])).toBe("a\nb");
  });
});

describe("markup", () => {
  it("the badge appears only when asked to", () => {
    expect(renderToStaticMarkup(createElement(PurchaseIntentBadge, { show: true }))).toContain("Ready to buy");
    expect(renderToStaticMarkup(createElement(PurchaseIntentBadge, { show: false }))).toBe("");
  });
  it("the panel shows stated values, says 'Not stated yet' for the rest, and claims nothing is saved or sent", () => {
    const html = renderToStaticMarkup(createElement(EnquiryReadingPanel, { reading: readEnquiry("Do you have rings under 3000?") }));
    expect(html).toContain("ring");
    expect(html).toContain("up to ₹3,000");
    expect(html).toContain("Not stated yet");
    expect(html).toContain("Not stated yet: style, occasion");
    expect(html).toMatch(/not saved, and never sent/);
  });
  it("a complete reading says everything was stated", () => {
    const html = renderToStaticMarkup(createElement(EnquiryReadingPanel, { reading: readEnquiry("minimal earrings for a gift under 2000") }));
    expect(html).toContain("Everything above was stated by the customer");
  });
});
