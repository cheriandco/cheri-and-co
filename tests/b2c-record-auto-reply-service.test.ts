/** recordAutoReply: server-only path. The signed-in client is used to prove the enquiry is theirs; the write goes through the service-role client only. Clients are faked. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ live: true, own: true, adminConfigured: true, userCalls: [] as string[], adminCalls: [] as { fn: string; args: Record<string, unknown> }[], adminError: null as null | { code?: string; message: string } }));
vi.mock("@/lib/auth/access", async (o) => ({ ...(await o<typeof import("@/lib/auth/access")>()), isLiveOrg: async () => h.live }));
vi.mock("@/services/live", async (orig) => ({
  ...(await orig<typeof import("@/services/live")>()),
  ctx: async () => ({ orgId: "org-1", userId: "u1", supabase: {
    from: (t: string) => { h.userCalls.push(`from:${t}`); const c = { select: () => c, eq: () => c, maybeSingle: async () => ({ data: h.own ? { id: "e1", customer_id: null, product_id: null, source: "instagram", status: "new", subject: "s", created_at: "t", last_message_at: "t" } : null, error: null }), insert: async () => ({ error: null }) }; return c; },
    rpc: async (fn: string) => { h.userCalls.push(`rpc:${fn}`); return { data: null, error: null }; },
  } }),
  fail: (e: { message: string }) => { throw new Error(`fail: ${e.message}`); },
  liveProduct: async () => null, liveProducts: async () => [], recordEnquiryHistory: async () => undefined, liveLog: async () => undefined,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdminClient: () => {
    if (!h.adminConfigured) throw new Error("Supabase admin access is not configured");
    return { rpc: async (fn: string, args: Record<string, unknown>) => { h.adminCalls.push({ fn, args }); return { data: h.adminError ? null : { id: "m1", enquiry_id: "e1", direction: "outbound", body: args.p_body, status: "auto_replied", product_id: null, approval_id: null, generated_by: "template", model: null, created_at: "t", auto_basis: "catalogue", delivery: "simulated", auto_policy_version: "v" }, error: h.adminError }; } };
  },
}));
import { recordAutoReply } from "@/services/b2c-live";

const E1 = "aaaaaaaa-0000-4000-8000-000000000001";
const input = { body: "Thank you for your message.", basis: "catalogue" as const, productId: null, policyVersion: "auto-reply-2026-12-a" };
beforeEach(() => { h.live = true; h.own = true; h.adminConfigured = true; h.userCalls = []; h.adminCalls = []; h.adminError = null; });

describe("recordAutoReply (server-only)", () => {
  it("writes through the service-role client, for the session's organisation, simulated only, never through the signed-in client", async () => {
    const r = await recordAutoReply(E1, input);
    expect(r).toMatchObject({ ok: true, message: { status: "auto_replied", delivery: "simulated", approvalId: null } });
    expect(h.adminCalls).toEqual([{ fn: "record_auto_reply", args: { p_org_id: "org-1", p_enquiry_id: E1, p_body: input.body, p_basis: "catalogue", p_delivery: "simulated", p_policy_version: "auto-reply-2026-12-a", p_product_id: null } }]);
    expect(h.userCalls).not.toContain("rpc:record_auto_reply");
  });
  it("an enquiry the signed-in user cannot see is refused before the service role is used", async () => {
    h.own = false;
    expect(await recordAutoReply(E1, input)).toMatchObject({ ok: false, reason: "not_found" });
    expect(h.adminCalls).toEqual([]);
  });
  it("without server-side database access it says so and writes nothing", async () => {
    h.adminConfigured = false;
    expect(await recordAutoReply(E1, input)).toMatchObject({ ok: false, reason: "invalid_state" });
    expect(h.adminCalls).toEqual([]);
  });
  it("a refusal by the database function (closed, answered, wrong channel) is reported, not thrown", async () => {
    h.adminError = { code: "P0001", message: "this enquiry already has a reply" };
    expect(await recordAutoReply(E1, input)).toMatchObject({ ok: false, reason: "invalid_state" });
  });
  it("a demo organisation gets 'not live' and no database call", async () => {
    h.live = false;
    expect(await recordAutoReply(E1, input)).toMatchObject({ ok: false, reason: "not_live" });
    expect(h.adminCalls).toEqual([]);
  });
});
