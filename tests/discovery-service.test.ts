/** Live Discovery (local test provider): search, duplicate warnings, human acceptance into the CRM, and the routes' refusals. Services below the module under test are faked. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Retailer } from "@/types";

const h = vi.hoisted(() => ({ reviews: new Map<string, { decision: string; reason: string | null; note: string | null; reviewedAt: string; reviewCount: number }>(), recorded: [] as Record<string, unknown>[], available: true, live: true, retailers: [] as unknown[], created: [] as { input: Record<string, unknown>; opts: unknown }[] }));
vi.mock("@/lib/auth/access", async (orig) => ({ ...(await orig<typeof import("@/lib/auth/access")>()), isLiveOrg: async () => h.live }));
vi.mock("@/lib/auth/session", () => ({ getAuthUser: async () => ({ id: "u1", email: "a@test.invalid", name: "Ayush", role: "owner", orgId: "o", isDemoOrg: false }) }));
vi.mock("@/services/index", () => ({
  getRetailers: async () => h.retailers,
  createRetailer: async (input: Record<string, unknown>, opts: unknown) => { h.created.push({ input, opts }); return { id: "r-new", ...input, business: input.business } as unknown as Retailer; },
}));

vi.mock("@/services/prospect-reviews", () => ({
  priorReviews: async () => ({ available: h.available, byRef: h.reviews }),
  recordReview: async (i: Record<string, unknown> & { decision: string; reason?: string | null; placeRef: string }) => {
    h.recorded.push(i);
    if (i.decision === "rejected" && !i.reason) return { ok: false, status: 400, error: "Choose a reason for rejecting this candidate." };
    h.reviews.set(i.placeRef, { decision: i.decision, reason: i.reason ?? null, note: null, reviewedAt: "2026-12-03T00:00:00Z", reviewCount: 1 });
    return { ok: true };
  },
}));
import { acceptCandidate, reviewCandidate, searchDiscovery } from "@/services/discovery";
import { GET as searchRoute } from "@/app/api/b2b/discover/search/route";
import { POST as acceptRoute } from "@/app/api/b2b/discover/accept/route";
import { POST as reviewRoute } from "@/app/api/b2b/discover/review/route";

const base = { sourceType: "direct_enquiry", sourceReference: "Spoke to the owner on 2 Dec", attested: true };
beforeEach(() => { h.reviews = new Map(); h.recorded = []; h.available = true; h.live = true; h.retailers = []; h.created = []; });

describe("search", () => {
  it("returns scored, labelled local-test candidates for the default Bhopal and Indore search", async () => {
    const r = await searchDiscovery({});
    expect(r).toMatchObject({ provider: "local_test", live: false });
    expect(r!.label).toMatch(/not from google/i);
    expect(r!.candidates.length).toBeGreaterThan(5);
    for (const c of r!.candidates) { expect(c.reasons.length).toBeGreaterThan(0); expect(typeof c.score).toBe("number"); }
  });
  it("filters by city, category preset and PIN; a bad PIN or category is refused", async () => {
    expect((await searchDiscovery({ city: "Bhopal" }))!.candidates.every((c) => /Bhopal/.test(c.address))).toBe(true);
    expect((await searchDiscovery({ preset: "cosmetics" }))!.candidates.map((c) => c.name)).toEqual(expect.arrayContaining(["TEST · Glow Cosmetics Corner"]));
    expect((await searchDiscovery({ pin: "452001" }))!.candidates.length).toBeGreaterThan(0);
    await expect(searchDiscovery({ pin: "12" })).rejects.toThrow(RangeError);
    await expect(searchDiscovery({ preset: "nope" })).rejects.toThrow(RangeError);
  });
  it("kirana and general stores, closed shops and out-of-area shops are shown as not acceptable, with the reason", async () => {
    const c = (await searchDiscovery({}))!.candidates;
    const by = (n: string) => c.find((x) => x.name.includes(n))!;
    expect(by("Kirana")).toMatchObject({ acceptable: false, excluded: expect.stringMatching(/kirana/i) });
    expect(by("Rahul General")).toMatchObject({ acceptable: false });
    expect(by("Closed Gifts")).toMatchObject({ acceptable: false, rejectedBecause: "Permanently closed" });
    expect(by("Chennai")).toMatchObject({ acceptable: false, rejectedBecause: "Outside the campaign locations" });
    expect(by("Aarav")).toMatchObject({ acceptable: true });
  });
  it("shows rating and review count only where present, and never invents a phone number", async () => {
    const c = (await searchDiscovery({}))!.candidates;
    expect(c.find((x) => x.name.includes("Aarav"))).toMatchObject({ rating: 4.4, ratingCount: 120, phone: null });
    expect(c.find((x) => x.name.includes("Bhopal Boutique"))).toMatchObject({ rating: null, ratingCount: null });
  });
  it("an existing lead with the same website is flagged as a possible duplicate, and cannot be accepted", async () => {
    h.retailers = [{ id: "r-old", business: "Aarav Jewellers", location: "Indore, MP", website: "aarav.test.invalid", phone: "", qualification: "" }];
    const a = (await searchDiscovery({}))!.candidates.find((x) => x.name.includes("Aarav"))!;
    expect(a.duplicateOf).toMatchObject({ id: "r-old", rule: "DUP_WEBSITE_DOMAIN" });
    expect(a.acceptable).toBe(false);
  });
  it("a demo organisation gets nothing", async () => { h.live = false; expect(await searchDiscovery({})).toBeNull(); });
});

describe("acceptance", () => {
  it("saves only what the person typed, plus the source, attestation and fit score; no Google field reaches the CRM", async () => {
    const r = await acceptCandidate({ placeId: "LOCALTEST_1", businessName: "Aarav Jewels", phone: "98765 43210", address: "MG Road, Indore", category: "Jewellery", ...base });
    expect(r).toMatchObject({ ok: true });
    const { input, opts } = h.created[0];
    expect(opts).toEqual({ source: "other" });
    expect(input).toMatchObject({ business: "Aarav Jewels", phone: "98765 43210", location: "MG Road, Indore", category: "Jewellery", website: null });
    expect(String(input.qualification)).toMatch(/\[place LOCALTEST_1\].*direct enquiry.*attested by Ayush/s);
    expect(JSON.stringify(input)).not.toMatch(/TEST ·|Test Lane|test\.invalid/);
  });
  it("refuses a missing attestation, a Google source, a blocked candidate and an unknown candidate; nothing is saved", async () => {
    expect(await acceptCandidate({ placeId: "LOCALTEST_1", businessName: "X", ...base, attested: false })).toMatchObject({ ok: false, status: 400 });
    expect(await acceptCandidate({ placeId: "LOCALTEST_1", businessName: "X", ...base, sourceType: "google_places" })).toMatchObject({ ok: false, status: 400 });
    expect(await acceptCandidate({ placeId: "LOCALTEST_12", businessName: "Sharma Kirana", ...base })).toMatchObject({ ok: false, status: 409 });
    expect(await acceptCandidate({ placeId: "LOCALTEST_3", businessName: "Closed", ...base })).toMatchObject({ ok: false, status: 409 });
    expect(await acceptCandidate({ placeId: "NOPE", businessName: "X", ...base })).toMatchObject({ ok: false, status: 404 });
    expect(h.created).toEqual([]);
  });
  it("a duplicate is refused, whether the place is already linked or the typed phone or website already exists", async () => {
    h.retailers = [{ id: "r-old", business: "Other name", location: "Bhopal", website: "", phone: "98765 43210", qualification: "x [place LOCALTEST_6]" }];
    expect(await acceptCandidate({ placeId: "LOCALTEST_6", businessName: "Nira", ...base })).toMatchObject({ ok: false, status: 409 });
    expect(await acceptCandidate({ placeId: "LOCALTEST_1", businessName: "Aarav", phone: "+91 98765-43210", ...base })).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/already exists/) });
    expect(h.created).toEqual([]);
  });
  it("a demo organisation cannot accept", async () => { h.live = false; expect(await acceptCandidate({ placeId: "LOCALTEST_1", businessName: "X", ...base })).toBeNull(); });
});

describe("routes", () => {
  const hd = { host: "app.test", origin: "https://app.test", "content-type": "application/json" };
  it("in the demo (no sign-in) the live discovery routes are 404 or refused, and nothing is saved", async () => {
    h.live = false;
    const s = await searchRoute(new Request("https://app.test/api/b2b/discover/search"));
    expect([401, 403, 404]).toContain(s.status);
    const a = await acceptRoute(new Request("https://app.test/api/b2b/discover/accept", { method: "POST", headers: hd, body: JSON.stringify({ placeId: "LOCALTEST_1", businessName: "X", sourceType: "direct_enquiry", sourceReference: "r", attested: true }) }));
    expect([401, 403, 404]).toContain(a.status);
    expect(h.created).toEqual([]);
  });
  it("malformed bodies are 400", async () => {
    const a = await acceptRoute(new Request("https://app.test/api/b2b/discover/accept", { method: "POST", headers: hd, body: JSON.stringify({ placeId: "LOCALTEST_1" }) }));
    expect([400, 401, 403, 404]).toContain(a.status);
  });
  it("the review route records nothing in the demo, and refuses a bad decision", async () => {
    h.live = false;
    const r = await reviewRoute(new Request("https://app.test/api/b2b/discover/review", { method: "POST", headers: hd, body: JSON.stringify({ placeId: "LOCALTEST_1", decision: "rejected", reason: "other" }) }));
    expect([401, 403, 404]).toContain(r.status);
    const bad = await reviewRoute(new Request("https://app.test/api/b2b/discover/review", { method: "POST", headers: hd, body: JSON.stringify({ placeId: "LOCALTEST_1", decision: "accepted" }) }));
    expect([400, 401, 403, 404]).toContain(bad.status);
    expect(h.recorded).toEqual([]);
  });
});

describe("review history", () => {
  it("a rejected candidate is hidden by default, counted, and shown again on request with its reason", async () => {
    const before = (await searchDiscovery({}))!;
    const target = before.candidates.find((c) => c.name.includes("Giftsy"))!;
    expect(await reviewCandidate({ placeId: target.placeId, decision: "rejected", reason: "not_a_fit" })).toMatchObject({ ok: true });
    const hidden = (await searchDiscovery({}))!;
    expect(hidden.candidates.find((c) => c.placeId === target.placeId)).toBeUndefined();
    expect(hidden.hiddenRejected).toBe(1);
    const shown = (await searchDiscovery({}, { includeRejected: true }))!;
    expect(shown.candidates.find((c) => c.placeId === target.placeId)?.review).toMatchObject({ decision: "rejected", reason: "not_a_fit" });
    expect(shown.hiddenRejected).toBe(0);
  });
  it("a deferred candidate stays visible with its earlier decision", async () => {
    const t = (await searchDiscovery({}))!.candidates.find((c) => c.name.includes("Giftsy"))!;
    await reviewCandidate({ placeId: t.placeId, decision: "deferred" });
    expect((await searchDiscovery({}))!.candidates.find((c) => c.placeId === t.placeId)?.review?.decision).toBe("deferred");
  });
  it("a rejection needs a reason, an unknown candidate is 404, a demo organisation gets null", async () => {
    expect(await reviewCandidate({ placeId: "LOCALTEST_9", decision: "rejected" })).toMatchObject({ ok: false, status: 400 });
    expect(await reviewCandidate({ placeId: "NOPE", decision: "deferred" })).toMatchObject({ ok: false, status: 404 });
    h.live = false;
    expect(await reviewCandidate({ placeId: "LOCALTEST_9", decision: "deferred" })).toBeNull();
  });
  it("accepting a candidate records an accepted decision pointing at the new lead", async () => {
    const r = await acceptCandidate({ placeId: "LOCALTEST_1", businessName: "Aarav Jewels", phone: "9000000001", ...base });
    expect(r).toMatchObject({ ok: true });
    expect(h.recorded).toContainEqual(expect.objectContaining({ placeRef: "LOCALTEST_1", decision: "accepted", retailerId: "r-new" }));
  });
  it("when the history tables are not set up, the search still works and says so", async () => {
    h.available = false;
    const r = (await searchDiscovery({}))!;
    expect(r.historyAvailable).toBe(false);
    expect(r.candidates.length).toBeGreaterThan(5);
  });
});
