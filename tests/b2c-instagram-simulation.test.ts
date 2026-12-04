/** Simulated Instagram conversations against a live organisation: what is recorded, and what is never claimed. Services below are faked. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/types";

const h = vi.hoisted(() => ({ autos: [] as Record<string, unknown>[], autoOk: true, live: true, logs: [] as string[], enquiries: [] as Record<string, unknown>[], followUps: [] as Record<string, unknown>[], products: [] as unknown[] }));
vi.mock("@/lib/auth/access", async (o) => ({ ...(await o<typeof import("@/lib/auth/access")>()), isLiveOrg: async () => h.live }));
vi.mock("@/services/live", () => ({ liveLog: async (e: { action: string }) => { h.logs.push(e.action); } }));
vi.mock("@/services/index", () => ({ getProducts: async () => h.products }));
vi.mock("@/services/b2c-live", () => ({
  createEnquiry: async (i: Record<string, unknown>) => { h.enquiries.push(i); return { ok: true, enquiry: { id: "enq-1" }, customer: { id: "c1", created: true } }; },
  recordAutoReply: async (id: string, i: Record<string, unknown>) => { h.autos.push({ id, ...i }); return h.autoOk ? { ok: true, message: {} } : { ok: false, reason: "invalid_state", error: "An automatic reply cannot be recorded for this enquiry." }; },
  createFollowUp: async (id: string, i: Record<string, unknown>) => { h.followUps.push({ id, ...i }); return { ok: true, followUp: {} }; },
}));
import { simulateInstagramMessage } from "@/services/b2c-auto";

const P: Product = { id: "p1", name: "Pearl hoop earrings", sku: "EAR-1", category: "Earrings", price: 1499, stock: 5, channels: [], status: "active", description: "Small pearl hoops." };
afterEach(() => vi.unstubAllEnvs());
beforeEach(() => { h.live = true; h.logs = []; h.enquiries = []; h.followUps = []; h.products = [P]; h.autos = []; h.autoOk = true; });

describe("simulated Instagram message", () => {
  it("a routine product question is stored as a simulated automatic reply on an enquiry: no approval, no follow-up, logged as simulated", async () => {
    const r = await simulateInstagramMessage({ handle: "asha.test", text: "Do you have pearl earrings?" });
    expect(r && !("error" in r) && r.outcome.handled).toBe("auto_replied");
    expect(h.enquiries).toHaveLength(1);
    expect(h.enquiries[0]).toMatchObject({ source: "instagram", customer: { instagram: "@asha.test" } });
    expect(h.autos).toHaveLength(1);
    expect(h.autos[0]).toMatchObject({ id: "enq-1", basis: "catalogue", productId: "p1", policyVersion: "auto-reply-2026-12-a" });
    expect(h.followUps).toEqual([]);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatch(/SIMULATED.*@asha\.test.*Not sent through Instagram/);
    expect(r && !("error" in r) && r.recorded).toMatch(/No approval was created/);
  });
  it("if the reply cannot be stored (migration not applied) the result says so; nothing is claimed as stored", async () => {
    h.autoOk = false;
    const r = await simulateInstagramMessage({ handle: "asha.test", text: "Do you have pearl earrings?" });
    expect(r && !("error" in r) && r.recorded).toMatch(/could not be stored/);
  });
  it("a refund request creates an enquiry for the customer's Instagram handle and a follow-up for Ayush with the reason and next action", async () => {
    const r = await simulateInstagramMessage({ handle: "@bina.test", name: "Bina", text: "I want a refund" });
    expect(r && !("error" in r) && r.outcome.handled).toBe("escalated");
    expect(h.enquiries[0]).toMatchObject({ source: "instagram", customer: { name: "TEST · Bina", instagram: "@bina.test" } });
    expect(h.followUps[0]).toMatchObject({ id: "enq-1", priority: "high" });
    expect(String(h.followUps[0].reason)).toMatch(/^Ayush: A refund/);
    expect(String(h.followUps[0].reason).length).toBeLessThanOrEqual(140);
    expect(h.logs[0]).toMatch(/Escalated to Ayush/);
    expect(h.autos).toEqual([]);
  });
  it("a bad handle is refused before anything runs; a demo organisation gets null", async () => {
    expect(await simulateInstagramMessage({ handle: "not a handle!", text: "hi" })).toMatchObject({ status: 400 });
    expect(h.logs).toEqual([]);
    h.live = false;
    expect(await simulateInstagramMessage({ handle: "@a", text: "hi" })).toBeNull();
  });
  it("with no catalogue it escalates as uncertain instead of inventing an answer", async () => {
    h.products = [];
    const r = await simulateInstagramMessage({ handle: "@c.test", text: "Do you have pearl earrings?" });
    expect(r && !("error" in r) && r.outcome.handled).toBe("escalated");
  });
});

describe("the simulator cannot contaminate a real organisation", () => {
  it("is refused in production: nothing is created, stored or logged", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const r = await simulateInstagramMessage({ handle: "@asha.test", text: "Do you have pearl earrings?" });
    expect(r).toMatchObject({ status: 403 });
    expect(h.enquiries).toEqual([]); expect(h.autos).toEqual([]); expect(h.followUps).toEqual([]); expect(h.logs).toEqual([]);
  });
  it("only fake test handles are accepted, so a real customer's handle is never matched", async () => {
    for (const handle of ["@priya.sharma.styles", "@realshop", "@contest_winner"]) {
      expect(await simulateInstagramMessage({ handle, text: "Do you have pearl earrings?" }), handle).toMatchObject({ status: 400 });
    }
    expect(h.enquiries).toEqual([]);
    for (const handle of ["@asha.test", "test_buyer", "@test1.demo"]) expect(await simulateInstagramMessage({ handle, text: "I want a refund" }), handle).not.toMatchObject({ status: 400 });
  });
  it("marks the customer, the enquiry message and (via the message) the subject on both paths", async () => {
    await simulateInstagramMessage({ handle: "@asha.test", name: "Asha", text: "Do you have pearl earrings?" });
    await simulateInstagramMessage({ handle: "@bina.test", text: "I want a refund" });
    for (const e of h.enquiries) {
      expect(String(e.message)).toMatch(/^\[SIMULATED\] /);
      expect((e.customer as { name: string }).name).toMatch(/^TEST · /);
    }
    expect(h.enquiries).toHaveLength(2);
  });
  it("the policy still decides on the customer's own words, not on the marker", async () => {
    const r = await simulateInstagramMessage({ handle: "@asha.test", text: "Do you have pearl earrings?" });
    expect(r && !("error" in r) && r.outcome.handled).toBe("auto_replied");
  });
});
