# Amazon Intelligence A-1: local integration

Status: built and tested locally. **No migration, no schema change, no Amazon call, no AI call.** Not committed. This milestone only connects the Amazon data that the M5 code already stores (`docs/M5_AMAZON_INTELLIGENCE.md`) to the live dashboard, the AI Business Orchestrator and the product pages. **Amazon SP-API is not connected or verified by this milestone**: the Amazon tables are still unapplied, so on a real database today every new surface shows an honest "not set up" or "not connected" state.

## What changed

| Item | Behaviour |
|---|---|
| A-1.1 Live dashboard | A live organisation's dashboard has an "Amazon intelligence" card with the stored insight count, counts by urgency and status, the most urgent open insight, and a state for no insights / not connected / tables missing / read failed. The demo dashboard is unchanged. |
| A-1.2 Orchestrator | The Amazon line of the live brief now states what was read instead of "Not connected to the database yet". Four situations are worded differently (below). The brief's shape is unchanged. |
| A-1.3 SKU mapping | The products list and product page show the Amazon listing matched by SKU at read time: Linked, Unlinked, SKU unavailable or Ambiguous match. Nothing is stored. |

## Files

Created: `src/lib/amazon/summary.ts` (pure summary, top-insight choice, headline), `src/lib/amazon/sku-match.ts` (pure matching), `src/services/amazon-summary.ts` (read-only service), `src/components/amazon-summary-card.tsx`, `src/components/amazon-listing-link.tsx`, `tests/amazon-a1.test.ts`, this document.
Modified: `src/types/index.ts` (optional `DashboardSummary.amazonLive`), `src/services/index.ts` (live dashboard and `liveBrief` only), `src/app/(app)/dashboard/page.tsx`, `src/app/(app)/products/page.tsx`, `src/app/(app)/products/[id]/page.tsx`.

## Data flow

```
dashboard / products page  ->  getAmazonSummary() / getProductListingLinks()   (src/services/amazon-summary.ts)
   -> amazonConfigStatus()  (server env: which environment and marketplace; no credentials are used or read)
   -> SupabaseAmazonRepo(user session client, org from the verified session, environment, marketplace).insights() / .products()
   -> pure functions: summarizeInsights / pickTopInsight / amazonHeadline / matchProductsToListings
```

Tables and fields read: `amazon_insights` (all columns the existing repo maps: `kind`, `severity`, `status`, `title`, `summary`, `recommendation`, `created_at`, and so on) and `amazon_products` (`seller_sku`, `asin`, `title`, `listing_status`, `issue_error_count`, `issue_warning_count`, `price`, `currency_code`); `products.sku` from the existing catalogue. No new field, column or metric. The summary shows only counts and one stored insight; no score is computed.

## Security and isolation

- Runs as the signed-in user's own Supabase session, so RLS applies. No service-role key, no new endpoint, no new route. Unauthenticated or session-less calls become the "unavailable" state; demo organisations return `null` and never read the Amazon tables.
- Every query carries the organisation from the verified session and the environment from server configuration (a request cannot choose either). Another organisation's or another environment's rows are never counted or shown (tested with seeded foreign rows).
- A failed read never crashes the page and never returns the database's message (`unavailable` carries no detail). Nothing is logged by this code.
- The code is read-only: a source guard test forbids insert/update/upsert/delete, `rpc(`, `fetch(`, the SP-API client and AI provider names in the new modules. `getAmazonSummary` is wrapped in React `cache`, so one request reads once.

## Insight summary rules

- "Open" is status `draft` (not yet sent to Approvals, not dismissed). "Needing action" is severity `act`.
- Most urgent open insight: highest severity (`act`, then `watch`, then `info`), newest first within a severity, then by id for a stable result. Submitted and dismissed insights are never chosen. If none are open, the card says so.
- The existing repo read returns at most 200 insights, so counts say "at least" when the limit is reached.
- Sandbox data is labelled SIMULATED on the card and in the Orchestrator line, as on the Amazon page.

## Empty and error states

| State | Dashboard card | Orchestrator line |
|---|---|---|
| Seller account not configured on the server | "Amazon is not connected" | "Amazon is not connected: the seller account is not configured on the server" |
| Tables not installed | "Amazon is not set up in this database yet" | "Amazon is not set up in this database yet" |
| Read failed | "Amazon insights are unavailable right now" | "Amazon insights are unavailable right now" |
| Tables exist, no insights | "No Amazon insights yet" | "Amazon is set up but has no insights yet" |
| Insights exist | counts and the top open insight | "N open insights, M needing action. Most urgent: ..." |

The Orchestrator adds no Amazon recommendations (`buildSuggestions` still gets no Amazon rows for a live organisation), so `getSuggestions` and "turn a suggestion into a task" are unchanged. It creates no approval, task or record.

## SKU matching rules

- Key = the SKU with leading and trailing whitespace trimmed. **Nothing else is normalised.** Amazon seller SKUs are case-sensitive, so `ring-1` and `RING-1` are different SKUs and are **not** linked; inner spaces, zeros and punctuation are never changed. The original strings are kept and displayed.
- One product and one listing with the same key: **Linked** (shows ASIN, title, listing status, error and warning counts, listed price; links to the Amazon Products tab).
- No listing: **Unlinked**. Blank or missing product SKU: **SKU unavailable**. A blank listing SKU is never linked to anything.
- More than one listing with the key, or more than one product with the key: **Ambiguous match** for every product involved; none is linked.
- Matching is within the organisation's listings for the configured environment and marketplace. Sandbox listings are real rows from Amazon's test data, so the product page shows a link only when such rows exist.

## Tests

`tests/amazon-a1.test.ts` (28 tests): summary and top-insight rules; dashboard with insights, with none, with a failing query, with tables missing or Amazon unconfigured, organisation and environment isolation, demo untouched, card rendering of every state; Orchestrator with real data, each state, no invented content, no write, no outbound request (the global `fetch` is stubbed and asserted never called, which also rules out Amazon and any AI provider); SKU matching for one match, none, missing product SKU, missing listing SKU, duplicate listings, duplicate products, case, whitespace, preserved originals, and organisation isolation. Mutation checks confirmed the top-insight, status filter and case rules fail when broken. These use a recording fake Supabase client: they prove application logic, **not RLS or the hosted database**, which remain unverified (the Amazon migration is not applied anywhere).

## Known limitations

- On a database without the Amazon tables, or without configured seller credentials, every new surface shows a "not connected" state; there is nothing to display until A-2/A-3.
- Counts are capped at the repo's 200-row read; `capped` is shown as "at least".
- The Orchestrator reports; it does not recommend Amazon actions, because the existing recommendation builder only understands sample rows.
- Only insights from the one configured environment are shown; if the environment setting is changed, the dashboard follows it.
- Matching is by SKU only; no ASIN or title matching, by design (those can be wrong).

## What remains

A-2: owner reviews and applies the Amazon schema (and the approval-guard proposal) to staging. A-3: seller connection, sandbox verification against real responses, first sync. A-4/A-5: competitor, pricing, review and click/purchase intake through client exports, each needing scope confirmation and schema approval. A-6: integration pass (reports, Orchestrator recommendations).
