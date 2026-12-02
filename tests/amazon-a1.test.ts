/** Amazon Intelligence A-1: local integration. The dashboard, the Orchestrator and the product pages read what is already stored for Amazon.
 *  Application logic only, with a recording fake Supabase client (the same approach as amazon-api.test.ts): these do NOT prove RLS or the hosted database,
 *  and nothing here talks to Amazon or any AI provider. */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  calls: [] as { table: string; op: string; eq: Record<string, unknown> }[],
  fault: null as null | ((table: string) => { code?: string; message: string } | null),
  rpcs: [] as string[],
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "u1@test.invalid" } }, error: null }) },
    rpc: async (fn: string) => { h.rpcs.push(fn); return { data: null, error: { code: "PGRST202", message: "function does not exist" } }; },
    from: (table: string) => {
      const call = { table, op: "select", eq: {} as Record<string, unknown> };
      h.calls.push(call);
      let single = false;
      const q: Record<string, unknown> = {
        select: () => q,
        insert: () => { call.op = "insert"; return q; }, update: () => { call.op = "update"; return q; }, upsert: () => { call.op = "upsert"; return q; }, delete: () => { call.op = "delete"; return q; },
        eq: (k: string, v: unknown) => { call.eq[k] = v; return q; },
        in: () => q, gte: () => q, not: () => q, order: () => q, limit: () => q, range: () => q, is: () => q, neq: () => q, lte: () => q, or: () => q,
        single: () => { single = true; return q; }, maybeSingle: () => { single = true; return q; },
        then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
          const fault = h.fault?.(table);
          if (fault) return resolve({ data: null, error: fault });
          const rows = (h.tables[table] ?? []).filter((r) => Object.entries(call.eq).every(([k, v]) => r[k] === v));
          resolve({ data: single ? (rows[0] ?? null) : rows, error: null });
        },
      };
      return q;
    },
  }),
}));

import { getDashboardSummary, getOrchestratorBrief } from "@/services";
import { getAmazonSummary, getProductListingLinks } from "@/services/amazon-summary";
import { amazonHeadline, pickTopInsight, summarizeInsights } from "@/lib/amazon/summary";
import { matchProductsToListings, skuKey } from "@/lib/amazon/sku-match";
import type { InsightRow, ProductRow } from "@/lib/amazon/repo";
import { AmazonSummaryCard } from "@/components/amazon-summary-card";
import { AmazonListingCell } from "@/components/amazon-listing-link";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER = "99999999-9999-4999-8999-999999999999";
const AMAZON_ENV = { AMAZON_SP_ENVIRONMENT: "sandbox", AMAZON_LWA_CLIENT_ID: "amzn1.application-oa2-client.test", AMAZON_LWA_CLIENT_SECRET: "test-client-secret", AMAZON_SP_REFRESH_TOKEN: "Atzr|test-refresh", AMAZON_SELLER_ID: "A1TESTSELLER" };
const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));

const dbInsight = (over: Row = {}): Row => ({
  id: crypto.randomUUID(), org_id: ORG, environment: "sandbox", marketplace_id: "A21TJRUUN4KGV", kind: "low_inventory", severity: "watch", title: "Low stock: Ring",
  summary: "4 units against 30 sold", recommendation: "Consider replenishing.", evidence: [{ metric: "Fulfillable units", value: 4, source: "Amazon FBA inventory" }],
  dedupe_key: crypto.randomUUID(), status: "draft", approval_id: null, period_start: null, period_end: null, created_at: "2026-11-10T10:00:00Z", ...over,
});
const dbListing = (sku: string, over: Row = {}): Row => ({
  id: crypto.randomUUID(), org_id: ORG, environment: "sandbox", marketplace_id: "A21TJRUUN4KGV", seller_sku: sku, asin: `B0${sku.length}TEST`, title: `Listing ${sku}`, brand: null, product_type: null,
  listing_status: ["BUYABLE"], listing_issues: [], issue_error_count: 0, issue_warning_count: 1, sales_rank: null, price: 499, currency_code: "INR", ...over,
});
const setMembership = (isDemo = false) => { h.tables.memberships = [{ user_id: "u1", org_id: ORG, role: "owner", organizations: { is_demo: isDemo } }]; };
const configure = () => { for (const [k, v] of Object.entries(AMAZON_ENV)) vi.stubEnv(k, v); };
const amazonReads = () => h.calls.filter((c) => c.table.startsWith("amazon_"));
const writes = () => h.calls.filter((c) => c.op !== "select");

const row = (over: Partial<InsightRow> = {}): InsightRow => ({
  id: crypto.randomUUID(), kind: "low_inventory", severity: "watch", title: "T", summary: "S", recommendation: "R", evidence: [], dedupeKey: crypto.randomUUID(),
  periodStart: null, periodEnd: null, status: "draft", approvalId: null, createdAt: "2026-11-10T10:00:00Z", ...over,
});
const listing = (sku: string, over: Partial<ProductRow> = {}): ProductRow => ({
  sellerSku: sku, asin: "B0TEST", title: `L ${sku}`, brand: null, productType: null, listingStatus: ["BUYABLE"], issueErrorCount: 0, issueWarningCount: 0, issues: [], price: 100, currencyCode: "INR", salesRank: null, ...over,
});

beforeEach(() => {
  vi.stubEnv("AUTH_MODE", "required");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test");
  vi.stubGlobal("fetch", fetchSpy);
  fetchSpy.mockClear(); h.calls.length = 0; h.rpcs.length = 0; h.fault = null;
  h.tables = { approvals: [], agent_activity: [], profiles: [], amazon_insights: [], amazon_products: [] };
  configure(); setMembership();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("A-1.1 insight summary (pure)", () => {
  it("counts by severity and status, and counts open (draft) insights", () => {
    const s = summarizeInsights([row({ severity: "act" }), row({ severity: "act", status: "submitted" }), row({ severity: "watch", status: "dismissed" }), row({ severity: "info" })], "production");
    expect(s).toMatchObject({ state: "ready", total: 4, open: 2, simulated: false, capped: false, bySeverity: { act: 2, watch: 1, info: 1 }, byStatus: { draft: 2, submitted: 1, dismissed: 1 } });
  });
  it("picks the highest-priority OPEN insight: act beats watch beats info, newest first within a severity, and submitted or dismissed are never chosen", () => {
    const rows = [
      row({ id: "a", title: "old act", severity: "act", createdAt: "2026-11-01T00:00:00Z" }), row({ id: "b", title: "new act", severity: "act", createdAt: "2026-11-09T00:00:00Z" }),
      row({ id: "c", title: "watch", severity: "watch", createdAt: "2026-11-12T00:00:00Z" }), row({ id: "d", title: "sent act", severity: "act", status: "submitted", createdAt: "2026-11-20T00:00:00Z" }),
      row({ id: "e", title: "dismissed act", severity: "act", status: "dismissed", createdAt: "2026-11-21T00:00:00Z" }),
    ];
    expect(pickTopInsight(rows)?.title).toBe("new act");
    expect(pickTopInsight(rows.filter((r) => r.severity !== "act"))?.title).toBe("watch");
    expect(pickTopInsight([row({ status: "submitted" }), row({ status: "dismissed" })])).toBeNull();
  });
  it("is empty for no rows, marks sandbox data as simulated, and flags a capped read", () => {
    expect(summarizeInsights([], "sandbox")).toEqual({ state: "empty", environment: "sandbox", simulated: true });
    expect(summarizeInsights([row(), row()], "sandbox", 2)).toMatchObject({ capped: true });
  });
  it("the Orchestrator headline names each state separately and never implies activity", () => {
    expect(amazonHeadline(null)).toMatch(/unavailable/);
    expect(amazonHeadline({ state: "unavailable" })).toMatch(/unavailable/);
    expect(amazonHeadline({ state: "not_configured", message: "x" })).toMatch(/not connected/);
    expect(amazonHeadline({ state: "tables_missing", environment: "sandbox" })).toMatch(/not set up in this database/);
    expect(amazonHeadline({ state: "empty", environment: "production", simulated: false })).toBe("Amazon is set up but has no insights yet");
    expect(amazonHeadline(summarizeInsights([row({ severity: "act", title: "Low stock: Ring" })], "sandbox"))).toBe("1 open insight, 1 needing action (simulated sandbox data). Most urgent: Low stock: Ring");
    expect(amazonHeadline(summarizeInsights([row({ status: "submitted" })], "production"))).toMatch(/Every insight has been sent on or dismissed/);
  });
});

describe("A-1.1 live dashboard", () => {
  it("a live organisation with insights gets real counts and the most urgent open insight; its own organisation only", async () => {
    h.tables.amazon_insights = [
      dbInsight({ severity: "act", title: "Listing errors: Ring", kind: "listing_issue" }), dbInsight({ severity: "watch" }), dbInsight({ severity: "info", status: "dismissed" }),
      dbInsight({ org_id: OTHER, severity: "act", title: "OTHER ORG SECRET" }), dbInsight({ environment: "production", severity: "act", title: "WRONG ENVIRONMENT" }),
    ];
    const d = await getDashboardSummary();
    expect(d.amazonLive).toMatchObject({ state: "ready", total: 3, open: 2, bySeverity: { act: 1, watch: 1, info: 1 }, byStatus: { draft: 2, submitted: 0, dismissed: 1 } });
    expect(d.amazonLive?.state === "ready" && d.amazonLive.top?.title).toBe("Listing errors: Ring");
    expect(JSON.stringify(d)).not.toMatch(/OTHER ORG SECRET|WRONG ENVIRONMENT/);
    expect(d.amazon).toEqual([]);                                   // sample rows never reach a live organisation
    for (const c of amazonReads()) expect(c.eq.org_id).toBe(ORG);   // every Amazon query carried the organisation
  });
  it("a live organisation without insights gets the empty state", async () => {
    expect((await getDashboardSummary()).amazonLive).toEqual({ state: "empty", environment: "sandbox", simulated: true });
  });
  it("a query failure becomes a state; the rest of the dashboard still loads", async () => {
    h.tables.tasks = [];
    h.fault = (t) => (t === "amazon_insights" ? { code: "XX000", message: "boom internal detail" } : null);
    const d = await getDashboardSummary();
    expect(d.amazonLive).toEqual({ state: "unavailable" });
    expect(JSON.stringify(d.amazonLive)).not.toMatch(/boom|internal/);   // the database message is not passed on
    expect(Array.isArray(d.funnel)).toBe(true);
  });
  it("tables not installed is its own state, and an unconfigured seller account is another", async () => {
    h.fault = (t) => (t === "amazon_insights" ? { code: "42P01", message: 'relation "public.amazon_insights" does not exist' } : null);
    expect((await getDashboardSummary()).amazonLive).toEqual({ state: "tables_missing", environment: "sandbox" });
    h.fault = null; vi.stubEnv("AMAZON_LWA_CLIENT_ID", "");
    expect((await getDashboardSummary()).amazonLive).toMatchObject({ state: "not_configured" });
    expect(amazonReads()).toHaveLength(1);                           // nothing was read when it was not configured
  });
  it("a demo organisation keeps its sample dashboard and never reads the Amazon tables", async () => {
    setMembership(true);
    const d = await getDashboardSummary();
    expect(d.amazonLive).toBeUndefined();
    expect(d.amazon.length).toBeGreaterThan(0);
    expect(amazonReads()).toHaveLength(0);
    expect(await getAmazonSummary()).toBeNull();
  });
  it("the card renders each state without crashing", () => {
    const render = (s: Parameters<typeof AmazonSummaryCard>[0]["summary"]) => renderToStaticMarkup(createElement(AmazonSummaryCard, { summary: s }));
    expect(render({ state: "unavailable" })).toMatch(/unavailable right now/);
    expect(render({ state: "not_configured", message: "m" })).toMatch(/not connected/);
    expect(render({ state: "tables_missing", environment: "sandbox" })).toMatch(/not set up in this database/);
    expect(render({ state: "empty", environment: "sandbox", simulated: true })).toMatch(/No Amazon insights yet[\s\S]*SIMULATED|SIMULATED[\s\S]*No Amazon insights yet/);
    const html = render(summarizeInsights([row({ severity: "act", title: "Fix <b>this</b>" }), row({ status: "submitted" })], "production"));
    expect(html).toMatch(/Most urgent open insight/); expect(html).toMatch(/Fix &lt;b&gt;this&lt;\/b&gt;/);
    expect(render(summarizeInsights([row({ status: "dismissed" })], "production"))).toMatch(/No open insights/);
  });
});

describe("A-1.2 Orchestrator", () => {
  const amazonLine = async () => (await getOrchestratorBrief()).agents.find((a) => a.key === "amazon")!;
  it("passes the real insight data in: counts and the most urgent open insight", async () => {
    h.tables.amazon_insights = [dbInsight({ severity: "act", title: "Low stock: Ring" }), dbInsight({ severity: "info" })];
    expect((await amazonLine()).headline).toBe("2 open insights, 1 needing action (simulated sandbox data). Most urgent: Low stock: Ring");
  });
  it("distinguishes no insights, tables missing, query failed and not configured", async () => {
    expect((await amazonLine()).headline).toBe("Amazon is set up but has no insights yet (simulated sandbox data)");
    h.fault = (t) => (t === "amazon_insights" ? { code: "42P01", message: "relation does not exist" } : null);
    expect((await amazonLine()).headline).toBe("Amazon is not set up in this database yet");
    h.fault = (t) => (t === "amazon_insights" ? { code: "XX000", message: "boom" } : null);
    expect((await amazonLine()).headline).toBe("Amazon insights are unavailable right now");
    h.fault = null; vi.stubEnv("AMAZON_SELLER_ID", "");
    expect((await amazonLine()).headline).toMatch(/^Amazon is not connected/);
  });
  it("invents nothing: no sample names, no Amazon recommendations, other agents unchanged, and a failure does not take the brief down", async () => {
    h.fault = (t) => (t === "amazon_insights" ? { code: "XX000", message: "boom" } : null);
    const b = await getOrchestratorBrief();
    expect(b.recommendations.filter((r) => r.agent === "amazon")).toEqual([]);
    expect(JSON.stringify(b)).not.toMatch(/SAMPLE|Aurelia|Moonlit/);
    expect(b.agents.map((a) => a.key)).toEqual(["b2c", "b2b", "amazon", "content", "crm"]);
    expect(b.agents.find((a) => a.key === "crm")!.headline).toMatch(/open tasks?/);
  });
  it("reads only: no write of any kind, no call to Amazon, no AI call, no approval or recommendation created", async () => {
    h.tables.amazon_insights = [dbInsight({ severity: "act" })];
    await getDashboardSummary(); await getOrchestratorBrief();
    expect(writes()).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();                          // no outbound request at all: not Amazon, not OpenAI, not anything
    expect(h.rpcs.every((f) => !/approval|decide/.test(f))).toBe(true);
  });
  it("the demo brief is unchanged", async () => {
    setMembership(true);
    expect((await amazonLine()).headline).toMatch(/^Top opportunity: /);
  });
});

describe("A-1.3 SKU matching (pure)", () => {
  const run = (products: { id: string; sku: string | null | undefined }[], listings: ProductRow[]) => matchProductsToListings(products, listings);
  it("one exact match links the listing and carries its existing fields", () => {
    const m = run([{ id: "p1", sku: "RING-1" }], [listing("RING-1", { asin: "B0RING", issueWarningCount: 2, price: 250 })]).get("p1");
    expect(m).toMatchObject({ status: "linked", listing: { sellerSku: "RING-1", asin: "B0RING", issueWarningCount: 2, price: 250, currencyCode: "INR" } });
  });
  it("no match is Unlinked", () => { expect(run([{ id: "p1", sku: "RING-1" }], [listing("OTHER")]).get("p1")).toEqual({ status: "unlinked" }); });
  it("a missing or blank product SKU is SKU unavailable, never matched, even against a blank listing SKU", () => {
    const m = run([{ id: "a", sku: null }, { id: "b", sku: undefined }, { id: "c", sku: "   " }, { id: "d", sku: "" }], [listing(""), listing("  ")]);
    for (const id of ["a", "b", "c", "d"]) expect(m.get(id)).toEqual({ status: "sku_unavailable" });
  });
  it("a missing listing SKU is never linked", () => {
    expect(run([{ id: "p1", sku: "RING-1" }], [listing(""), listing("   ")]).get("p1")).toEqual({ status: "unlinked" });
  });
  it("two listings with the same SKU are ambiguous: nothing is silently linked", () => {
    expect(run([{ id: "p1", sku: "RING-1" }], [listing("RING-1"), listing("RING-1 ")]).get("p1")).toEqual({ status: "ambiguous", candidates: 2 });
  });
  it("two products with the same SKU are both ambiguous, so one listing is never attached to both", () => {
    const m = run([{ id: "p1", sku: "RING-1" }, { id: "p2", sku: " RING-1" }], [listing("RING-1")]);
    expect(m.get("p1")).toMatchObject({ status: "ambiguous" }); expect(m.get("p2")).toMatchObject({ status: "ambiguous" });
  });
  it("case differences do NOT match (Amazon SKUs are case-sensitive, so a case-insensitive link could be wrong)", () => {
    expect(run([{ id: "p1", sku: "ring-1" }], [listing("RING-1")]).get("p1")).toEqual({ status: "unlinked" });
    const both = run([{ id: "p1", sku: "ring-1" }], [listing("RING-1"), listing("ring-1")]).get("p1");
    expect(both).toMatchObject({ status: "linked", listing: { sellerSku: "ring-1" } });   // the exact one, never the other casing
  });
  it("leading and trailing whitespace is trimmed on both sides; inner differences are never normalised", () => {
    expect(run([{ id: "p1", sku: "  RING-1\t" }], [listing("RING-1")]).get("p1")?.status).toBe("linked");
    expect(run([{ id: "p1", sku: "RING-1" }], [listing(" RING-1 ")]).get("p1")?.status).toBe("linked");
    expect(run([{ id: "p1", sku: "RING 1" }], [listing("RING-1"), listing("RING  1"), listing("RING1")]).get("p1")?.status).toBe("unlinked");
    expect(run([{ id: "p1", sku: "RING-01" }], [listing("RING-1")]).get("p1")?.status).toBe("unlinked");
    expect(skuKey("  A b  ")).toBe("A b");
  });
  it("preserves the original values: matching never changes the listing's SKU", () => {
    const l = listing(" RING-1 ");
    expect(run([{ id: "p1", sku: "RING-1" }], [l]).get("p1")).toMatchObject({ listing: { sellerSku: " RING-1 " } });
    expect(l.sellerSku).toBe(" RING-1 ");
  });
  it("renders every outcome with the agreed wording", () => {
    const cell = (match: Parameters<typeof AmazonListingCell>[0]["match"]) => renderToStaticMarkup(createElement(AmazonListingCell, { match }));
    expect(cell({ status: "unlinked" })).toMatch(/Unlinked/);
    expect(cell({ status: "sku_unavailable" })).toMatch(/SKU unavailable/);
    expect(cell({ status: "ambiguous", candidates: 2 })).toMatch(/Ambiguous match/);
    expect(cell(run([{ id: "p", sku: "R" }], [listing("R", { title: "A <i>ring</i>" })]).get("p"))).toMatch(/A &lt;i&gt;ring&lt;\/i&gt;/);
  });
});

describe("A-1.3 SKU matching (service, organisation isolation)", () => {
  const prods = [{ id: "p1", sku: "RING-1" }, { id: "p2", sku: "ONLY-OTHER-ORG" }, { id: "p3", sku: null }];
  it("matches against this organisation's listings only, scoped to the configured environment", async () => {
    h.tables.amazon_products = [dbListing("RING-1"), dbListing("ONLY-OTHER-ORG", { org_id: OTHER }), dbListing("RING-1", { environment: "production", asin: "WRONGENV" })];
    const r = await getProductListingLinks(prods);
    expect(r?.state).toBe("ready");
    expect(r?.links.p1).toMatchObject({ status: "linked", listing: { sellerSku: "RING-1" } });
    expect(r?.links.p1.status === "linked" && r.links.p1.listing.asin).not.toBe("WRONGENV");
    expect(r?.links.p2).toEqual({ status: "unlinked" });          // another organisation's listing is invisible
    expect(r?.links.p3).toEqual({ status: "sku_unavailable" });
    for (const c of amazonReads()) expect(c.eq.org_id).toBe(ORG);
    expect(writes()).toEqual([]);
  });
  it("is a state, not an exception, when Amazon is unconfigured, missing or failing; null for a demo organisation", async () => {
    h.fault = (t) => (t === "amazon_products" ? { code: "42P01", message: "does not exist" } : null);
    expect((await getProductListingLinks(prods))?.state).toBe("tables_missing");
    h.fault = (t) => (t === "amazon_products" ? { code: "XX000", message: "boom" } : null);
    expect((await getProductListingLinks(prods))?.state).toBe("unavailable");
    h.fault = null; vi.stubEnv("AMAZON_SELLER_ID", "");
    expect((await getProductListingLinks(prods))?.state).toBe("not_configured");
    vi.unstubAllEnvs(); vi.stubEnv("AUTH_MODE", "required"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid"); vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test"); setMembership(true);
    expect(await getProductListingLinks(prods)).toBeNull();
  });
});

describe("A-1 guards", () => {
  it("the new modules contain no write, no Amazon client, no AI provider and no service-role key", () => {
    for (const f of ["src/lib/amazon/summary.ts", "src/lib/amazon/sku-match.ts", "src/services/amazon-summary.ts", "src/components/amazon-summary-card.tsx", "src/components/amazon-listing-link.tsx"]) {
      const s = readFileSync(f, "utf8");
      expect(s, f).not.toMatch(/\.(insert|update|upsert|delete)\(|SpApiClient|openai|fetch\(|SERVICE_ROLE|service_role|rpc\(/i);
    }
  });
});
