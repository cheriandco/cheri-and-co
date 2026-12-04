/** Edge cases for the B2B prospect scoring and the Discovery exclusions: generic wording, ambiguity, missing data, kirana, closed and out-of-area. */
import { describe, expect, it } from "vitest";
import { evaluateCandidate, scorePlace } from "@/lib/prospecting/scoring";
import { exclusionReason, viewCandidate } from "@/lib/prospecting/local-discovery";
import { LOCATIONS, comps, place } from "./helpers/places-fixtures";

const shop = (displayName: string | undefined, types: string[], over: Partial<Parameters<typeof place>[0]> = {}) =>
  place({ displayName, types: [...types, "store"], primaryType: types[0], businessStatus: "OPERATIONAL", userRatingCount: 40, rating: 4.3, nationalPhoneNumber: "0731 1111111", websiteUri: "https://t.example", formattedAddress: "Test Road, Indore, Madhya Pradesh 452001", addressComponents: comps({ street: true, city: "Indore", state: "Madhya Pradesh" }), ...over });
const score = (p: ReturnType<typeof place>) => scorePlace({ place: p, locations: LOCATIONS, detailsFresh: true });

describe("generic wording", () => {
  it("a store merely named 'Jewellery' or 'Jewellery Store' is not treated as precious-metal-only", () => {
    for (const n of ["Indore Jewellery", "City Jewellery Store", "Kavya Jewellery Collection"]) {
      const r = score(shop(n, ["jewelry_store"]));
      expect(r.flags, n).not.toContain("POSSIBLE_PRECIOUS_METAL_JEWELLER");
      expect(r.criteria.category.points, n).toBe(24);
    }
  });
  it("explicit gold, silver, diamond or hallmark wording lowers the category, even with a generic jewellery type", () => {
    for (const n of ["Shree Gold Jewellers", "Silver and Diamond House", "Hallmark Gold Palace"]) {
      const r = score(shop(n, ["jewelry_store"]));
      expect(r.criteria.category.points, n).toBeLessThan(24);
      expect(r.flags, n).toContain("POSSIBLE_PRECIOUS_METAL_JEWELLER");
    }
  });
  it("gold-plated or artificial wording keeps a high category", () => {
    expect(score(shop("Gold Plated Artificial Jewellery", ["jewelry_store"])).criteria.category.points).toBe(24);
  });
});

describe("priority bands for Cheri & Co.", () => {
  it("precious-metal-led jewellers are LOW even when everything else is complete; imitation and fashion jewellery are HIGH", () => {
    for (const n of ["Shree Gold Jewellers", "Silver and Diamond House", "Hallmark Gold Palace"]) expect(score(shop(n, ["jewelry_store"])).band, n).toBe("low");
    for (const n of ["Nira Imitation Jewellery", "Meera Fashion Jewellery", "Rose Jewellery and Accessories Boutique", "Aarav Collections"]) expect(score(shop(n, ["jewelry_store"])).band, n).toBe("high");
  });
  it("gold wording beside fashion, imitation or artificial wording does not demote", () => {
    expect(score(shop("Gold Plated Artificial Jewellery", ["jewelry_store"])).band).toBe("high");
  });
  it("a low band never auto-qualifies or auto-rejects: it still goes to a person", () => {
    const p = shop("Shree Gold Jewellers", ["jewelry_store"]);
    expect(evaluateCandidate({ place: p, locations: LOCATIONS, known: [] }).outcome).toEqual({ status: "needs_review", band: "low" });
  });
  it("beauty, gift and novelty retailers are not demoted to low by this rule", () => {
    expect(score(shop("Glow Cosmetics Corner", ["cosmetics_store"])).band).not.toBe("low");
    expect(score(shop("Giftsy Gift Shop", ["gift_shop"])).band).not.toBe("low");
  });
});

describe("missing and odd data", () => {
  it("a candidate with no name still scores without throwing, and cannot score as a priority category from nothing", () => {
    const r = score(shop(undefined, ["store"]));
    expect(r.total).toBeLessThan(77);
    expect(Number.isFinite(r.total)).toBe(true);
  });
  it("a shop with a name but no phone, website or ratings is scored, and the missing facts earn no points", () => {
    const r = score(shop("Nira Imitation Jewellery", ["jewelry_store"], { nationalPhoneNumber: undefined, websiteUri: undefined, rating: undefined, userRatingCount: undefined }));
    expect(r.criteria.contactability.points).toBeLessThan(10);
    expect(r.criteria.activity.points).toBeLessThan(10);
  });
  it("the same input always gives the same total", () => {
    const p = shop("Nira Imitation Jewellery", ["jewelry_store"]);
    expect(score(p).total).toBe(score(p).total);
  });
});

describe("exclusions and outcomes", () => {
  it("kirana, general and provision stores are excluded by name or by type", () => {
    expect(exclusionReason(shop("Sharma Kirana Store", ["store"]))).toMatch(/not a target/i);
    expect(exclusionReason(shop("Gupta General Stores", ["store"]))).toMatch(/not a target/i);
    expect(exclusionReason(shop("Daily Provision Mart", ["store"]))).toMatch(/not a target/i);
    expect(exclusionReason(shop("Fresh Mart", ["grocery_store"]))).toMatch(/not a target/i);
    expect(exclusionReason(shop("Nira Imitation Jewellery", ["jewelry_store"]))).toBeNull();
  });
  it("a permanently closed shop is rejected and not acceptable", () => {
    const p = shop("Closed Fashion Jewellery", ["jewelry_store"], { businessStatus: "CLOSED_PERMANENTLY" });
    const v = viewCandidate(p, evaluateCandidate({ place: p, locations: LOCATIONS, known: [] }));
    expect(v).toMatchObject({ outcome: "rejected", acceptable: false, rejectedBecause: "Permanently closed" });
  });
  it("a shop outside the campaign cities is rejected and not acceptable", () => {
    const p = shop("Chennai Fashion Jewellery", ["jewelry_store"], { formattedAddress: "Test Road, Chennai, Tamil Nadu 600001", addressComponents: comps({ street: true, city: "Chennai", state: "Tamil Nadu" }) });
    const v = viewCandidate(p, evaluateCandidate({ place: p, locations: LOCATIONS, known: [] }));
    expect(v).toMatchObject({ outcome: "rejected", acceptable: false });
  });
  it("a high-scoring candidate is never auto-qualified: it still needs a person's review", () => {
    const p = shop("Nira Imitation Jewellery", ["jewelry_store"]);
    expect(evaluateCandidate({ place: p, locations: LOCATIONS, known: [] }).outcome.status).toBe("needs_review");
  });
});
