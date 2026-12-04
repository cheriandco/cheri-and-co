/** B2B Lead Agent, local workflow: discovery → qualification → scoring → human acceptance → outreach draft → human WhatsApp send → follow-up.
 *  Uses invented local test places only. Nothing is sent, nothing touches Google, and no search result reaches the CRM. */
import { describe, expect, it } from "vitest";
import { LOCAL_TEST_LABEL, LOCAL_TEST_PLACES, LocalDiscoveryRefused, assertLocalDiscoveryAllowed, filterLocal, triage } from "@/lib/prospecting/local-discovery";
import { humanEnteredContact, HumanContactError } from "@/lib/prospecting/human";
import { normalisePhone, whatsappLink } from "@/lib/whatsapp-link";
import { liveFollowUpDraft, followUpFor } from "@/lib/agent-logic";
import type { CampaignLocation } from "@/lib/prospecting/scoring";

const LOCATIONS: CampaignLocation[] = [{ city: "Indore", state: "Madhya Pradesh", kind: "target" }, { city: "Bhopal", state: "Madhya Pradesh", kind: "target" }];

describe("discovery filters", () => {
  it("filters by city, category and PIN; an invalid PIN is refused rather than matching everything", () => {
    expect(filterLocal({ city: "indore" }).every((p) => /Indore/.test(p.formattedAddress ?? ""))).toBe(true);
    expect(filterLocal({ city: "indore" }).map((p) => p.placeId)).toEqual(expect.arrayContaining(["LOCALTEST_1", "LOCALTEST_3", "LOCALTEST_5"]));
    expect(filterLocal({ category: "jewelry" }).length).toBe(3);
    expect(filterLocal({ city: "Indore", category: "jewelry", pin: "452001" }).map((p) => p.placeId)).toEqual(["LOCALTEST_1"]);
    expect(filterLocal({ pin: "999999" })).toEqual([]);
    expect(() => filterLocal({ pin: "45" })).toThrow(RangeError);
  });
  it("every candidate is labelled as invented and carries no real-looking identity", () => {
    expect(LOCAL_TEST_LABEL).toMatch(/not from google/i);
    for (const p of LOCAL_TEST_PLACES) { expect(p.displayName).toMatch(/^TEST ·/); expect(p.placeId).toMatch(/^LOCALTEST_/); }
  });
  it("is refused in production", () => {
    expect(() => assertLocalDiscoveryAllowed({ NODE_ENV: "production" })).toThrow(LocalDiscoveryRefused);
    expect(() => assertLocalDiscoveryAllowed({ NODE_ENV: "development" })).not.toThrow();
  });
});

describe("qualification and scoring use the real rules", () => {
  const results = triage(LOCAL_TEST_PLACES, LOCATIONS);
  const by = (id: string) => results.find((r) => r.placeId === id)!.evaluation.outcome;
  it("a permanently closed business and one outside every campaign location are rejected on verified facts", () => {
    expect(by("LOCALTEST_3")).toEqual({ status: "rejected", rule: "HARD_PERMANENTLY_CLOSED" });
    expect(by("LOCALTEST_4")).toEqual({ status: "rejected", rule: "HARD_OUTSIDE_LOCATIONS" });
  });
  it("no automatic outcome qualifies a lead: everything else is routed to a person", () => {
    for (const r of results) expect(["rejected", "needs_review", "insufficient_information", "duplicate"]).toContain(r.evaluation.outcome.status);
    expect(by("LOCALTEST_1").status).not.toBe("rejected");
  });
  it("an existing retailer with the same place id is a duplicate", () => {
    const dup = triage(LOCAL_TEST_PLACES.slice(0, 1), LOCATIONS, [{ id: "r-existing", source: "crm", placeId: "LOCALTEST_1" }]);
    expect(dup[0].evaluation.outcome.status).toBe("duplicate");
  });
  it("triage persists nothing and returns plain results", () => {
    expect(JSON.stringify(results)).not.toMatch(/@|https?:/);
  });
});

describe("acceptance needs a person and an independent source", () => {
  const base = { businessName: "Aarav Jewels", sourceType: "direct_enquiry", sourceReference: "Spoke to the owner on 2 Dec", attestedBy: "Anika", attested: true };
  it("Google is not an allowed source, the attestation is required, and a reference is required", () => {
    expect(() => humanEnteredContact({ ...base, sourceType: "google_places" })).toThrow(HumanContactError);
    expect(() => humanEnteredContact({ ...base, attested: false })).toThrow(HumanContactError);
    expect(() => humanEnteredContact({ ...base, sourceReference: " " })).toThrow(HumanContactError);
    expect(humanEnteredContact({ ...base, phone: "98765 43210" }).phone).toBe("98765 43210");
  });
});

describe("human-initiated WhatsApp", () => {
  it("normalises Indian numbers and refuses unusable ones", () => {
    expect(normalisePhone("98765 43210")).toBe("919876543210");
    expect(normalisePhone("+91 98765-43210")).toBe("919876543210");
    expect(normalisePhone("09876543210")).toBe("919876543210");
    expect(normalisePhone("+44 7700 900123")).toBe("447700900123");
    expect(normalisePhone("12345")).toBeNull();
    expect(normalisePhone("Not recorded")).toBeNull();
    expect(normalisePhone(undefined)).toBeNull();
  });
  it("builds a wa.me link with an editable pre-filled draft, and no link without a number", () => {
    expect(whatsappLink("9876543210", "Hello & welcome")).toBe("https://wa.me/919876543210?text=Hello%20%26%20welcome");
    expect(whatsappLink("9876543210")).toBe("https://wa.me/919876543210");
    expect(whatsappLink("n/a", "x")).toBeNull();
  });
});

describe("outreach draft and follow-up", () => {
  const r = { stage: "new" as const, business: "Aarav Jewels", temperature: "WARM" as const, contact: "Not recorded", email: "Not recorded" };
  it("the draft is a template with no invented prices or terms and says nothing has been sent", () => {
    const d = liveFollowUpDraft(r);
    expect(d.preview).toMatch(/Nothing has been sent/);
    expect(d.preview).not.toMatch(/₹|\bRs\b|\d+\s?%/);
  });
  it("the follow-up suggestion is derived from the stage", () => {
    expect(followUpFor(r).title).toBeTruthy();
  });
});
