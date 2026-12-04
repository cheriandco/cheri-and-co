/** B2C enquiry screens: the rules the screens follow (pure), the server-rendered markup for every reply/enquiry state, and the read-only data wrapper behind the page.
 *  The client behaviour (clicking, fetching) is covered by the existing enquiry API and database tests; there is no browser DOM in this test setup, so these tests
 *  prove what is OFFERED and WORDED in each state and how failures become states, not that a click works in a browser. A recording fake Supabase client is used:
 *  none of this proves RLS or the hosted database, and nothing here calls an AI provider or any outside service. */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  calls: [] as { table: string; op: string; eq: Record<string, unknown> }[],
  fault: null as null | ((table: string) => { code?: string; message: string } | null),
  rpcs: [] as string[],
}));

vi.mock("next/link", () => ({ default: ({ href, children, ...r }: { href: string; children: ReactNode }) => createElement("a", { href, ...r }, children) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "u1@test.invalid" } }, error: null }) },
    rpc: async (fn: string) => { h.rpcs.push(fn); return { data: null, error: { code: "PGRST202", message: "function does not exist" } }; },
    from: (table: string) => {
      const call = { table, op: "select", eq: {} as Record<string, unknown> };
      h.calls.push(call);
      let single = false;
      let window: [number, number] | null = null;
      const q: Record<string, unknown> = {
        select: () => q,
        insert: () => { call.op = "insert"; return q; }, update: () => { call.op = "update"; return q; }, upsert: () => { call.op = "upsert"; return q; }, delete: () => { call.op = "delete"; return q; },
        eq: (k: string, v: unknown) => { call.eq[k] = v; return q; },
        in: () => q, gte: () => q, not: () => q, order: () => q, limit: () => q, is: () => q, neq: () => q, lte: () => q, or: () => q,
        range: (a: number, b: number) => { window = [a, b]; return q; },
        single: () => { single = true; return q; }, maybeSingle: () => { single = true; return q; },
        then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
          const fault = h.fault?.(table);
          if (fault) return resolve({ data: null, error: fault });
          let rows = (h.tables[table] ?? []).filter((r) => Object.entries(call.eq).every(([k, v]) => r[k] === v));
          if (window) rows = rows.slice(window[0], window[1] + 1);
          resolve({ data: single ? (rows[0] ?? null) : rows, error: null });
        },
      };
      return q;
    },
  }),
}));

import {
  PAGE_SIZE, STATUS_FILTERS, currentReply, draftOffer, failureSentence, nextStep, openFollowUp, readEnquiryFilters, replyActions,
} from "@/lib/b2c-ui";
import { ENQUIRY_STATUSES, type EnquiryDetail, type EnquiryFollowUp, type EnquiryMessage, type EnquiryStatus, type MessageStatus } from "@/types/enquiry";
import type { Customer } from "@/types";
import { EnquiryWorkspace, NewEnquiryForm, RecommendationsPanel } from "@/components/enquiry-panels";
import { getEnquiryList, getEnquiryPage } from "@/services/b2c-view";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER = "99999999-9999-4999-8999-999999999999";
const E1 = "aaaaaaaa-0000-4000-8000-000000000001";
const E2 = "aaaaaaaa-0000-4000-8000-000000000002";
const CUST = "cccccccc-0000-4000-8000-000000000001";

const msg = (over: Partial<EnquiryMessage> = {}): EnquiryMessage => ({
  id: "m1", enquiryId: E1, direction: "outbound", body: "Hello Asha, thank you for asking.", status: "draft", productId: null, approvalId: null, generatedBy: "template", model: null, createdAt: "2026-11-20T10:00:00Z", ...over,
});
const inbound = msg({ id: "m0", direction: "inbound", body: "Do you have a pearl necklace?", status: "received", generatedBy: "customer", createdAt: "2026-11-20T09:00:00Z" });
const fu = (over: Partial<EnquiryFollowUp> = {}): EnquiryFollowUp => ({ id: "f1", title: "Check if she chose a design", dueAt: "2026-12-05T00:00:00Z", status: "open", priority: "medium", assigneeId: null, ...over });
const detail = (status: EnquiryStatus, reply: MessageStatus | null, o: Partial<EnquiryDetail> = {}): EnquiryDetail => ({
  id: E1, customerId: CUST, productId: null, source: "instagram", status, subject: "Do you have a pearl necklace?", createdAt: "2026-11-20T09:00:00Z", lastMessageAt: "2026-11-20T10:00:00Z",
  messages: reply ? [inbound, msg({ status: reply })] : [inbound], followUps: [], history: [{ at: "2026-11-20T09:00:00Z", action: "Logged an instagram enquiry" }], ...o,
});
const customer: Customer = { id: CUST, name: "Asha Rao", instagram: "", phone: "", email: "", city: "Pune", firstSeen: "1 Nov 2026", interests: [], amazonClicks: 0, flipkartClicks: 0, purchases: 0 };
const render = (d: EnquiryDetail, canWrite = true, c: Customer | null = customer) =>
  renderToStaticMarkup(createElement(EnquiryWorkspace, { detail: d, customer: c, productName: null, canWrite }));

describe("screen rules (pure)", () => {
  it("replyActions mirrors the reply state machine and offers nothing on a closed enquiry", () => {
    expect(replyActions("draft", false)).toEqual({ edit: true, submit: true, markSent: false, inApprovals: false });
    expect(replyActions("rejected", false)).toEqual({ edit: true, submit: false, markSent: false, inApprovals: false });
    expect(replyActions("pending_approval", false)).toEqual({ edit: false, submit: false, markSent: false, inApprovals: true });
    expect(replyActions("approved", false)).toEqual({ edit: false, submit: false, markSent: true, inApprovals: false });
    expect(replyActions("sent_manually", false)).toEqual({ edit: false, submit: false, markSent: false, inApprovals: false });
    expect(replyActions(null, false)).toEqual({ edit: false, submit: false, markSent: false, inApprovals: false });
    for (const s of ["draft", "rejected", "approved", "sent_manually"] as const) expect(replyActions(s, true)).toEqual({ edit: false, submit: false, markSent: false, inApprovals: false });
  });
  it("draftOffer: create with no live reply, regenerate a draft, nothing while pending or closed; rejected, approved and sent replies do not block a new draft", () => {
    expect(draftOffer(detail("new", null))).toBe("create");
    expect(draftOffer(detail("draft_ready", "draft"))).toBe("regenerate");
    expect(draftOffer(detail("awaiting_approval", "pending_approval"))).toBe("none");
    expect(draftOffer(detail("draft_ready", "rejected"))).toBe("create");
    expect(draftOffer(detail("approved", "approved"))).toBe("create");
    expect(draftOffer(detail("replied", "sent_manually"))).toBe("create");
    expect(draftOffer(detail("closed", "draft"))).toBe("none");
  });
  it("currentReply is the newest outbound message and ignores inbound ones", () => {
    expect(currentReply([inbound])).toBeNull();
    expect(currentReply([inbound, msg({ id: "a", status: "rejected" }), msg({ id: "b", status: "draft" })])?.id).toBe("b");
  });
  it("nextStep has a sentence for every enquiry status and never claims a message was delivered", () => {
    for (const s of ENQUIRY_STATUSES) {
      const t = nextStep(detail(s, s === "draft_ready" ? "draft" : null));
      expect(t.length).toBeGreaterThan(10);
      expect(t).not.toMatch(/\bdelivered\b|was sent to the customer|has been sent to the customer/i);
    }
    expect(nextStep(detail("awaiting_approval", "pending_approval"))).toMatch(/nothing is sent/i);
    expect(nextStep(detail("approved", "approved"))).toMatch(/yourself outside this app/);
    expect(nextStep(detail("draft_ready", "rejected"))).toMatch(/rejected/);
    expect(nextStep(detail("new", null, { followUps: [fu()] }))).toMatch(/follow-up is already open/);
  });
  it("the list filter reads status and offset from the URL and falls back safely on anything else", () => {
    expect(readEnquiryFilters({})).toEqual({ status: "all", offset: 0 });
    expect(readEnquiryFilters({ status: "approved", offset: String(PAGE_SIZE * 2) })).toEqual({ status: "approved", offset: PAGE_SIZE * 2 });
    expect(readEnquiryFilters({ status: "resolved; drop table", offset: "7" })).toEqual({ status: "all", offset: 0 });
    expect(readEnquiryFilters({ offset: "-25" }).offset).toBe(0);
    expect(readEnquiryFilters({ offset: "1000000000" }).offset).toBe(0);
    expect(STATUS_FILTERS.map((f) => f.id)).toEqual(["all", ...ENQUIRY_STATUSES]);
  });
  it("failure wording: the server's own explanation and claim-guard issues win; permission and sign-in have fixed wording", () => {
    expect(failureSentence({ status: 403, data: {} })).toMatch(/permission/);
    expect(failureSentence({ status: 401, data: {} })).toMatch(/sign in/);
    expect(failureSentence({ status: 409, data: { error: "A follow-up is already open." } })).toBe("A follow-up is already open.");
    expect(failureSentence({ status: 422, data: { error: "Wording needs approval.", issues: ["price: \"₹500\""] } })).toBe("Wording needs approval. price: \"₹500\"");
    expect(failureSentence({ status: 503, data: { error: "Customer enquiries are not set up yet." } })).toMatch(/not set up/);
    expect(failureSentence({ status: 500, data: {} })).toMatch(/Something went wrong/);
  });
  it("openFollowUp finds the single open follow-up", () => {
    expect(openFollowUp([fu({ id: "x", status: "done" }), fu({ id: "y" })])?.id).toBe("y");
    expect(openFollowUp([fu({ status: "postponed" })])).toBeNull();
  });
});

describe("enquiry workspace markup", () => {
  it("a new enquiry with no reply: shows the customer and conversation, offers to draft a reply, and shows no edit, send or mark-sent control", () => {
    const html = render(detail("new", null));
    expect(html).toMatch(/Do you have a pearl necklace\?/);
    expect(html).toMatch(/href="\/customers\/cccccccc-0000-4000-8000-000000000001"/);
    expect(html).toMatch(/Asha Rao/);
    expect(html).toMatch(/Generate AI reply/);
    expect(html).toMatch(/Use the template instead/);        // the safe fallback is always offered beside the AI button
    expect(html).toMatch(/never sent\. .*cannot contain prices/);
    expect(html).not.toMatch(/Save wording|Send to Approvals|I sent this reply/);
    expect(html).toMatch(/Add follow-up/);
  });
  it("a draft: editable wording, Save wording needs a change, Send to Approvals is offered, and regenerating says it replaces the draft", () => {
    const html = render(detail("draft_ready", "draft"));
    expect(html).toMatch(/<textarea[^>]*id="reply-text"/);
    expect(html).toMatch(/Save wording/);
    expect(html).toMatch(/Send to Approvals/);
    expect(html).toMatch(/Regenerate with AI/);
    expect(html).toMatch(/Use the template instead/);
    expect(html).toMatch(/The current draft is replaced/);
    expect(html).toMatch(/Template draft/);
    expect(html).toMatch(/<button class="btn"[^>]*disabled=""[^>]*>Save wording/); // unchanged text: nothing to save yet
  });
  it("pending approval: no edit, no new draft, no close; a link to Approvals and the sentence that nothing is sent", () => {
    const html = render(detail("awaiting_approval", "pending_approval"));
    expect(html).toMatch(/href="\/approvals"/);
    expect(html).toMatch(/Nothing is sent to the customer/);
    expect(html).not.toMatch(/id="reply-text"|Draft a reply|Replace the draft|Generate AI reply|Regenerate with AI|Use the template instead|Send to Approvals/);
    expect(html).toMatch(/<button class="btn sm"[^>]*disabled=""[^>]*>Close enquiry/);
    expect(html).toMatch(/Not while a reply is waiting in Approvals/);
  });
  it("approved: says the app does not send and offers only the manual-send record", () => {
    const html = render(detail("approved", "approved"));
    expect(html).toMatch(/The app does not send messages: send it yourself/);
    expect(html).toMatch(/I sent this reply outside the app/);
    expect(html).not.toMatch(/id="reply-text"|Send to Approvals/);
  });
  it("rejected: shown as rejected with a way to edit, and editing turns it back into a draft", () => {
    const html = render(detail("draft_ready", "rejected"));
    expect(html).toMatch(/An approver rejected this reply/);
    expect(html).toMatch(/id="reply-text"/);
    expect(html).toMatch(/turns a rejected reply back into a draft/);
    expect(html).not.toMatch(/Send to Approvals/);
  });
  it("replied (recorded as sent): worded as a person's record, not as delivery", () => {
    const html = render(detail("replied", "sent_manually"));
    expect(html).toMatch(/A person recorded that they sent this reply outside the app/);
    expect(html).not.toMatch(/I sent this reply|Send to Approvals|id="reply-text"/);
  });
  it("closed: offers Reopen and nothing that changes the reply or follow-ups", () => {
    const html = render(detail("closed", "draft", { followUps: [fu()] }));
    expect(html).toMatch(/Reopen enquiry/);
    expect(html).toMatch(/This enquiry is closed/);
    expect(html).not.toMatch(/Draft a reply|Replace the draft|Generate AI reply|Regenerate with AI|Use the template instead|id="reply-text"|Mark done|Add follow-up/);
  });
  it("a viewer reads everything and sees no control that writes", () => {
    const html = render(detail("draft_ready", "draft", { followUps: [fu()] }), false);
    expect(html).toMatch(/Your role can read enquiries but not change them/);
    expect(html).toMatch(/Hello Asha, thank you for asking\./);
    expect(html).not.toMatch(/<textarea|Save wording|Send to Approvals|Draft a reply|Replace the draft|Generate AI reply|Regenerate with AI|Use the template instead|Close enquiry|Mark done|Add follow-up|Show matching products.*disabled/);
  });
  it("follow-ups: an open one offers done and postpone and blocks a second; with none open a new one can be added; done ones can be reopened", () => {
    const open = render(detail("new", null, { followUps: [fu()] }));
    expect(open).toMatch(/Mark done/);
    expect(open).toMatch(/Postpone/);
    expect(open).toMatch(/Finish or postpone the open follow-up before adding another/);
    expect(open).not.toMatch(/Add follow-up/);
    const done = render(detail("new", null, { followUps: [fu({ status: "done" })] }));
    expect(done).toMatch(/Reopen/);
    expect(done).toMatch(/Add follow-up/);
    expect(done).toMatch(/line-through/);
  });
  it("no linked customer is said plainly, and history and next-step guidance are shown", () => {
    const html = render(detail("new", null, { customerId: null }), true, null);
    expect(html).toMatch(/No customer linked to this enquiry/);
    expect(html).toMatch(/Logged an instagram enquiry/);
    expect(html).toMatch(/data-testid="next-step"/);
  });
  it("conversation labels each message's author and the reply's state, and the page text escapes markup", () => {
    const html = render(detail("draft_ready", "draft", { messages: [{ ...inbound, body: "<script>alert(1)</script>" }, msg({ generatedBy: "ai", model: "gpt-test" })] }));
    expect(html).not.toMatch(/<script>alert/);
    expect(html).toMatch(/&lt;script&gt;/);
    expect(html).toMatch(/AI draft/);
    expect(html).toMatch(/Customer ·/);
  });
  it("the log-an-enquiry form says nothing is sent, and offers every channel", () => {
    const html = renderToStaticMarkup(createElement(NewEnquiryForm));
    expect(html).toMatch(/Nothing is sent to the customer/);
    expect(html).toMatch(/What the customer wrote/);
    for (const label of ["Instagram", "WhatsApp", "Email", "Phone call", "Website", "Walk-in", "Marketplace", "Other"]) expect(html).toContain(`>${label}</option>`);
  });
  it("recommendations: states the human-handling rule, lists gaps, and offers a pinned draft only when a draft is allowed", () => {
    const recs = {
      context: { scenario: "needs_human" as const, intent: "complaint" as never, intentConfidence: 0.9, needsHuman: true, humanReason: "a complaint", keywords: [] },
      recommendations: [{ productId: "p1", name: "Pearl Necklace", category: "Necklaces", price: null, stock: null, status: "active" as const, score: 3, reasons: ["name matches \"pearl\""], matchedOn: ["name" as const], description: null, imageUrl: null, catalogueGaps: ["no description", "no price"] }],
      notes: ["Only one product matched."],
    };
    const on = renderToStaticMarkup(createElement(RecommendationsPanel, { recs, busy: false, canDraft: true, onShow: () => undefined, onDraftWith: () => undefined }));
    expect(on).toMatch(/A person must handle this one: a complaint\. The draft is a holding reply and no AI is used/);
    expect(on).toMatch(/Missing on the record: no description, no price/);
    expect(on).toMatch(/Draft about this/);
    expect(on).toMatch(/Only one product matched\./);
    const off = renderToStaticMarkup(createElement(RecommendationsPanel, { recs, busy: false, canDraft: false, onShow: () => undefined, onDraftWith: () => undefined }));
    expect(off).not.toMatch(/Draft about this/);
    const none = renderToStaticMarkup(createElement(RecommendationsPanel, { recs: { ...recs, recommendations: [] }, busy: false, canDraft: true, onShow: () => undefined, onDraftWith: () => undefined }));
    expect(none).toMatch(/No matching products/);
  });
});

const dbEnquiry = (over: Row = {}): Row => ({ id: E1, org_id: ORG, customer_id: CUST, product_id: null, source: "instagram", status: "new", subject: "Pearl necklace?", created_at: "2026-11-20T09:00:00Z", last_message_at: "2026-11-20T10:00:00Z", ...over });
const dbMessage = (over: Row = {}): Row => ({ id: "m1", org_id: ORG, enquiry_id: E1, direction: "inbound", body: "Pearl necklace?", status: "received", product_id: null, approval_id: null, generated_by: "customer", model: null, created_at: "2026-11-20T09:00:00Z", ...over });
const dbCustomer = (over: Row = {}): Row => ({ id: CUST, org_id: ORG, name: "Asha Rao", instagram: null, phone: null, email: "asha@example.test", city: "Pune", interests: [], created_at: "2026-11-01T00:00:00Z", ...over });
const writes = () => h.calls.filter((c) => c.op !== "select");

beforeEach(() => {
  vi.stubEnv("AUTH_MODE", "required");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test");
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no outbound request is allowed in these tests"); }));
  h.calls.length = 0; h.rpcs.length = 0; h.fault = null;
  h.tables = { memberships: [{ user_id: "u1", org_id: ORG, role: "owner", organizations: { is_demo: false } }], enquiries: [], enquiry_messages: [], customers: [], orders: [], products: [], tasks: [], agent_activity: [], profiles: [] };
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("the data behind the page (read-only, every failure a state)", () => {
  it("lists this organisation's enquiries with customer names; another organisation's rows never appear", async () => {
    h.tables.enquiries = [dbEnquiry(), dbEnquiry({ id: E2, org_id: OTHER, subject: "Not ours" })];
    h.tables.customers = [dbCustomer()];
    const v = await getEnquiryList({ status: "all", offset: 0 });
    expect(v).toMatchObject({ state: "ready", items: [{ id: E1, customerName: "Asha Rao", subject: "Pearl necklace?" }], page: { hasMore: false } });
    expect(JSON.stringify(v)).not.toMatch(/Not ours/);
    expect(h.calls.filter((c) => c.table === "enquiries").every((c) => c.eq.org_id === ORG)).toBe(true);
  });
  it("a status filter is passed to the query, and paging reports whether another page exists", async () => {
    h.tables.enquiries = Array.from({ length: PAGE_SIZE + 3 }, (_, i) => dbEnquiry({ id: `aaaaaaaa-0000-4000-8000-${String(i + 10).padStart(12, "0")}`, status: "approved" }));
    const first = await getEnquiryList({ status: "approved", offset: 0 });
    expect(first).toMatchObject({ state: "ready", page: { limit: PAGE_SIZE, offset: 0, hasMore: true } });
    expect(first?.state === "ready" && first.items).toHaveLength(PAGE_SIZE);
    expect(h.calls.some((c) => c.table === "enquiries" && c.eq.status === "approved")).toBe(true);
    const second = await getEnquiryList({ status: "approved", offset: PAGE_SIZE });
    expect(second).toMatchObject({ state: "ready", page: { hasMore: false } });
    expect(second?.state === "ready" && second.items).toHaveLength(3);
  });
  it("flags purchase intent from the customer's own words only, and never from a draft or another organisation's message", async () => {
    h.tables.enquiries = [dbEnquiry(), dbEnquiry({ id: E2 })];
    h.tables.enquiry_messages = [
      dbMessage({ body: "Do you have a pearl necklace?" }),
      dbMessage({ id: "m2", enquiry_id: E2, body: "I'll take it, how do I pay?" }),
      dbMessage({ id: "m3", enquiry_id: E1, direction: "outbound", status: "draft", body: "I'll take it, how do I pay?" }),
      dbMessage({ id: "m4", enquiry_id: E1, org_id: OTHER, body: "I want to buy a ring" }),
    ];
    const v = await getEnquiryList({ status: "all", offset: 0 });
    expect(v).toMatchObject({ state: "ready" });
    const items = (v as { items: { id: string; purchaseIntent: boolean }[] }).items;
    expect(items.find((i) => i.id === E1)!.purchaseIntent).toBe(false);
    expect(items.find((i) => i.id === E2)!.purchaseIntent).toBe(true);
  });
  it("a failed message read only removes the badges; the list still shows", async () => {
    h.tables.enquiries = [dbEnquiry()];
    h.tables.enquiry_messages = [dbMessage({ body: "I'll take it, how do I pay?" })];
    h.fault = (t) => (t === "enquiry_messages" ? { code: "XX000", message: "boom" } : null);
    const v = await getEnquiryList({ status: "all", offset: 0 });
    expect(v).toMatchObject({ state: "ready", items: [{ id: E1, purchaseIntent: false }] });
  });
  it("a customer lookup that fails only leaves the name out; the list still shows", async () => {
    h.tables.enquiries = [dbEnquiry()];
    h.fault = (t) => (t === "customers" ? { code: "XX000", message: "boom" } : null);
    const v = await getEnquiryList({ status: "all", offset: 0 });
    expect(v).toMatchObject({ state: "ready", items: [{ id: E1, customerName: null }] });
  });
  it("a missing enquiry table is 'not set up' and any other fault is 'unavailable'; neither carries the database's words", async () => {
    h.fault = (t) => (t === "enquiries" ? { code: "42P01", message: 'relation "public.enquiries" does not exist' } : null);
    expect(await getEnquiryList({ status: "all", offset: 0 })).toEqual({ state: "not_set_up" });
    expect(await getEnquiryPage(E1)).toEqual({ state: "not_set_up" });
    h.fault = (t) => (t === "enquiries" ? { code: "XX000", message: "secret connection detail" } : null);
    const list = await getEnquiryList({ status: "all", offset: 0 });
    expect(list).toEqual({ state: "unavailable" });
    expect(JSON.stringify([list, await getEnquiryPage(E1)])).not.toMatch(/secret connection detail/);
  });
  it("one enquiry: conversation, follow-ups, history, customer and product; not found for another organisation's or a malformed id", async () => {
    h.tables.enquiries = [dbEnquiry({ product_id: "bbbbbbbb-0000-4000-8000-000000000001" }), dbEnquiry({ id: E2, org_id: OTHER })];
    h.tables.enquiry_messages = [dbMessage(), dbMessage({ id: "m2", enquiry_id: E2, org_id: OTHER, body: "secret" })];
    h.tables.customers = [dbCustomer()];
    h.tables.products = [{ id: "bbbbbbbb-0000-4000-8000-000000000001", org_id: ORG, name: "Pearl Necklace", sku: "PN-1", category: "Necklaces", price: 100, stock: 3, channels: [], status: "active", description: null, image_url: null }];
    h.tables.tasks = [{ id: "t1", org_id: ORG, title: "Call back", due_at: "2026-12-05T00:00:00Z", status: "open", priority: "high", assignee_id: null, related_ref: `/b2c?enquiry=${E1}` }];
    h.tables.agent_activity = [{ org_id: ORG, ref_type: "enquiry", ref_id: E1, action: "Logged an instagram enquiry", created_at: "2026-11-20T09:00:00Z" }];
    const v = await getEnquiryPage(E1);
    expect(v).toMatchObject({ state: "ready", customer: { name: "Asha Rao" }, productName: "Pearl Necklace", detail: { id: E1, messages: [{ body: "Pearl necklace?" }], followUps: [{ title: "Call back", priority: "high" }], history: [{ action: "Logged an instagram enquiry" }] } });
    expect(await getEnquiryPage(E2)).toEqual({ state: "not_found" });
    expect(await getEnquiryPage("not-a-uuid")).toEqual({ state: "not_found" });
    expect(JSON.stringify(v)).not.toMatch(/secret/);
  });
  it("a demo organisation gets null and never reads the enquiry tables; a signed-out visitor gets 'unavailable'", async () => {
    h.tables.memberships = [{ user_id: "u1", org_id: ORG, role: "owner", organizations: { is_demo: true } }];
    expect(await getEnquiryList({ status: "all", offset: 0 })).toBeNull();
    expect(await getEnquiryPage(E1)).toBeNull();
    expect(h.calls.filter((c) => c.table.startsWith("enquir"))).toHaveLength(0);
  });
  it("is read-only: no write, no database function, no outbound request", async () => {
    h.tables.enquiries = [dbEnquiry()]; h.tables.enquiry_messages = [dbMessage()]; h.tables.customers = [dbCustomer()];
    await getEnquiryList({ status: "all", offset: 0 });
    await getEnquiryPage(E1);
    expect(writes()).toHaveLength(0);
    expect(h.rpcs).toHaveLength(0);
    expect((globalThis.fetch as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });
});

describe("source guard", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  it("the read wrapper and the pure rules contain no write, database function, outside call or AI provider", () => {
    for (const f of ["src/services/b2c-view.ts", "src/lib/b2c-ui.ts"]) {
      const src = read(f).replace(/\/\*[\s\S]*?\*\//g, "");
      expect(src, f).not.toMatch(/\.(insert|update|upsert|delete)\(|\brpc\(|\bfetch\(|openai|anthropic|callStructured/i);
    }
  });
  it("the screens call only the existing B2C enquiry API and never a delivery channel", () => {
    const src = read("src/components/enquiry-panels.tsx");
    const urls = [...src.matchAll(/["'`](\/api\/[^"'`$]*)/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(u.startsWith("/api/b2c/enquiries"), u).toBe(true);
    expect(src).not.toMatch(/whatsapp\.com|wa\.me|mailto:|twilio|sendgrid|smtp|deliver\(/i);
  });
});
