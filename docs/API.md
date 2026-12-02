# API.md — HTTP API source of truth (draft for review)

**Status: DRAFT.** Describes the routes that exist in `src/app/api` today. In the default `AUTH_MODE=demo` (the public demo, and `main`) all of them serve **mock or in-memory
data** with no authentication. On the feature branch with `AUTH_MODE=required`, every route needs a verified session, a role permission and a membership, and a real
(non-demo) organisation is served from its own database rows: see section 7. Do not run the default demo mode with real client data.

See `docs/DATABASE.md` for the legend (confirmed / requested / assumption / open question).

## 1. Confirmed implementation

### 1.1 Conventions
- Next.js App Router route handlers, JSON in and out.
- Input validation is hand-written in `src/lib/validate.ts` (`readJson`, `str`, `isStage`, `isPriority`). Invalid input returns `400`; unknown resources/ids return `404`.
- Handlers call the service layer (`src/services/index.ts`) and never touch mock data directly.
- Errors are `{ "error": "message" }`.
- The actor for audit entries is the hardcoded string "Anika" (`TODO(auth)` in the approvals route).
- Approvals can only be decided while `pending`: a second decision returns `409` and writes no audit entry. (This replaces the earlier behaviour where a rejected approval could still be approved.)
- Known behaviour to fix before any real use: the `range` query parameter is not validated (unknown values behave like `7d`).

### 1.2 Routes
| Method & path | Purpose | Notes |
|---|---|---|
| `GET /api/dashboard/summary?range=` | KPIs, funnel, trend, agents, and the dashboard lists | `range`: `today`, `7d`, `30d`, `90d`, `custom`. Only scales four KPI counts (mock behaviour). `custom` behaves like `7d`. |
| `GET /api/leads` | B2B retailer list | Same data as `/api/retailers`. In a live organisation each record carries the saved `score`/`temperature` and a `scoring` explanation (factors, points); see `docs/B2B_LEAD_SCORING.md`. |
| `GET /api/retailers` · `GET /api/retailers/:id` | Retailers | `404` when unknown. |
| `GET /api/customers` · `GET /api/customers/:id` | Customers | `404` when unknown. |
| `GET /api/conversations` | Conversations with messages | No `:id` route. |
| `GET /api/products` | Product list | Sample data. |
| `GET /api/content` · `GET /api/content/calendar` | Content items; calendar returns items that are not yet published | |
| `GET /api/tasks` · `POST /api/tasks` | List / create task | `POST` body: `title` (1–200 chars, required), `due`, `assignee`, `priority` (`high`/`medium`/`low`, default `medium`). Returns `201`. |
| `PATCH /api/tasks/:id` | Update status / due / assignee | `status`: `open`/`done`/`postponed`. |
| `PATCH /api/customers/:id` · `PATCH /api/retailers/:id` | Edit a customer / retailer (live organisations; M2) | Same body as `POST /api/customers` / `/api/retailers`; every editable field is replaced (blank clears). `400` invalid; `403` viewer or database refusal; `404` not in this organisation, or the sample demo. A retailer's stage and score are not changed. |
| `POST /api/import/:resource` | CSV import for `customers`, `retailers`, `tasks`, `orders` (live organisations; M2) | Body `{ csv, commit? }`. No `commit`: preview, nothing saved. `commit: true`: re-check and save valid, non-duplicate rows; returns `{ report, created, failed }`. Max 200 rows. `400` no `csv`; `403` viewer or cross-site; `404` unknown resource or sample demo. See `docs/M2_DATA_ENTRY_AND_IMPORT.md`. |
| `PATCH /api/pipeline/:id` (alias `/api/leads/:id`) | Move a pipeline card | Body `{ "stage": <PipelineStage>, "lostReason"?: string }`; id is the **deal** id (`d-<retailerId>`). In a live organisation the database enforces the stage transition matrix: a refused move is a **409** with a plain message; `lostReason` (max 500) is stored only with a move to `lost`. See `docs/B2B_LEAD_INTEGRITY.md` (needs migration `20261115...`, not yet applied). |
| `GET /api/approvals` | All approvals | |
| `POST /api/approvals/:id/approve` · `/reject` · `/edit` | Decide an approval | Optional `note` (≤500). `edit` requires `title` and/or `preview` (≤6000). Each successful call appends an audit entry. `404` unknown id; `409` already decided; `422` when approving a Content draft that contains prohibited wording. Approving executes, sends and publishes nothing. |
| `GET /api/agents/status` · `GET /api/agents/activity` | Five agents' status; activity log | |
| `GET /api/amazon/insights` | Demo: Amazon sample tables. Live organisation (M5): stored rules-based insights for the configured Amazon environment | See `docs/M5_AMAZON_INTELLIGENCE.md`. |
| `GET /api/amazon/connection` · `POST /api/amazon/connection` | Live organisations (M5): connection state (any member) · verify the Amazon India connection (`amazon:sync`, owner/admin) | `404` for demo organisations; `503` when Amazon is not configured or the tables are not installed. Read-only toward Amazon. |
| `POST /api/amazon/sync` | Live organisations (M5): run ONE bounded sync step `{ kind: orders\|catalog\|inventory\|reports }` (`amazon:sync`, owner/admin) | Answers `{ status: done\|more\|waiting\|failed, counts, retryAfterMs? }`; the browser repeats until done. No background worker. The environment comes from server configuration, never the request. |
| `POST /api/amazon/insights/generate` | Live organisations (M5): run the deterministic rules over synchronised data (`agents:run`) | No AI and no call to Amazon. |
| `POST /api/amazon/insights/:id/queue` | Live organisations (M5): send one insight to Approvals (`agents:run`) | `409` for sandbox (simulated) insights, already queued or dismissed; `404` unknown; `422` claim guard. Approving records a decision only. |
| `GET /api/reports` | Report sections | Mock numbers. |
| `POST /api/agents/b2c/run` | Run the B2C Sales Agent prototype | Body `{ "enquiry": string }`, 1–1000 chars. Returns a `B2CAgentResult`. **Drafts only: nothing is sent, stored or logged.** `messageSent` is always `false`. |
| `POST /api/agents/content/run` | Draft content for a SAMPLE product or pack | See §1.4. Returns `{ draft, note? }`. **Nothing is stored, sent or published.** |
| `POST /api/agents/content/submit` | Queue a draft for human review | Same body. The server regenerates the draft, then creates a `pending` Content approval. `201`; `404` unknown target; `409` identical draft already pending; `422` blocked draft. |
| `GET/POST /api/b2b/leads/:id/tasks` | B2B lead follow-up tasks (B-3) | GET `data:read`, POST `tasks:write` `{ title, due?, priority?, description? }`. Live organisations only; needs the B-3 migration (`503` before it). See `docs/B2B_LEAD_TASKS.md`. |
| `PATCH /api/b2b/leads/:id/tasks/:taskId` | Edit or complete a lead task | `tasks:write`; any of `title, due, priority, description, status`. `404` for another lead or organisation; `409` if reopening would duplicate a pending task. |
| `GET/POST /api/b2b/leads/:id/activities` | B2B sales activity history (B-4) | GET `data:read` (`?limit`, `?includeStages=true`); POST `pipeline:write` `{ type, description, occurredAt? }`, type is call, whatsapp, email, meeting, note or follow_up_outcome. Records only; nothing is sent. Append-only. Needs the B-4 migration (`503` before it). See `docs/B2B_LEAD_ACTIVITY.md`. |
| `GET /api/b2b/retailers/:id/activities` | Activity across a retailer's leads | `data:read`. |
| `GET/POST /api/b2b/stale` | Stale leads (no stage change for 14 days) and their follow-up tasks | GET lists (`data:read`); POST creates one task per stale lead without a recent one, at most 50 per run (`tasks:write`). No scheduler. |
| `GET /api/b2b/report` | B2B sales report (B-6) | `data:read` (every role). `?range=30d\|90d\|365d\|all` (default 90d) or `range=custom&from=YYYY-MM-DD&to=YYYY-MM-DD` (`to` is the last day included), `?bucket=day\|week\|month`. Returns `{ window, report }` from one read-only database function; `400` for a bad date range, `404` in the sample demo, `503` until the B-6 migration (and B-1, B-3, B-4) are applied. See `docs/B2B_SALES_REPORT.md`. |
| `GET/POST /api/b2b/leads/:id/handoff` | Won lead to customer / order handoff (B-7) | GET `data:read`: retailer, recorded handoff, matching customers (by email, phone, Instagram) and linkable orders. POST needs `pipeline:write` and `orders:write`: `{ customer?: {mode:"link",id}\|{mode:"create",name,...}, order?: {mode:"none"}\|{mode:"link",id}\|{mode:"create",total?,lineItems?} }`. Only a won lead; atomic and repeatable; `409` for a duplicate customer (with `matches`), a changed completed handoff or any rule refusal; no total means no order and a pending handoff. Needs the B-7 migration (`503` before it). See `docs/B2B_WON_HANDOFF.md`. |
| `POST /api/b2b/leads/:id/handoff/correct` | Correct a wrong handoff (B-7) | Owner/admin only (`handoff:correct`). Body `{ reason }` (1 to 500 characters, required, else `400`). Marks the active handoff corrected and keeps it; nothing is deleted or edited, the stage is untouched, one activity row is written; the lead can then be handed off again. `404` when there is no active handoff. See `docs/B2B_WON_HANDOFF.md`. |

**B2C enquiry endpoints (live organisations only; 503 until the B2C migrations are applied; demo organisations get 404; signed-out callers get 401).** Writes need permission `enquiries:write` (owner, admin, approver, staff) and same-site JSON; reads need membership (a viewer may read). Another organisation's ids are always 404. Nothing here sends a message to a customer.

| Route | Purpose | Notes |
|---|---|---|
| `GET /api/b2c/enquiries` | List enquiries, newest activity first | `?status=&customerId=&limit=&offset=` (limit 1–100, default 50); `page: { limit, offset, hasMore }`. Bad filters are 400. |
| `POST /api/b2c/enquiries` | Log an enquiry | `{ source, message, productId?, customerId? \| customer?: { name, email?, phone?, instagram?, city? } }` → 201 `{ data, customer: { id, created } \| null, warning? }`. The customer is found or created **inside the same database transaction** (email, then Instagram, then phone; phone match is country-code aware; ambiguity links nobody and sets `warning`). The same message from the same customer on the same channel within 10 minutes → **409** `{ existingId }`. |
| `GET /api/b2c/enquiries/:id` | Conversation, follow-ups, history | 404 for unknown, malformed or other-organisation ids. |
| `GET /api/b2c/enquiries/:id/messages` | Paginated messages, oldest first | `?limit=&offset=`; stable order (time, then id); each message carries its approval status. |
| `POST /api/b2c/enquiries/:id/recommendations` | Grounded product recommendations | Image URL, `catalogueGaps`, `catalogueNotes`; nothing invented. |
| `POST /api/b2c/enquiries/:id/reply` | Draft a reply (template; AI only if enabled) | Scenario-aware (`product_enquiry`, `comparison`, `purchase_intent`, `general`, `needs_human`); `needs_human` never reaches AI. Saved as a draft, never sent. |
| `POST /api/b2c/enquiries/:id/messages/:mid/{edit,submit,mark-sent}` | Edit a draft, send it to the Approval Centre, record that a person sent it | Submit is atomic and idempotent; approval is decided in Approvals only. |
| `POST /api/b2c/enquiries/:id/follow-up` | Create a follow-up | `{ dueDate, reason, priority?, assigneeId? }`; one **open** follow-up per enquiry (unique index) → 409. |
| `PATCH /api/b2c/enquiries/:id/follow-ups/:fid`, `POST …/complete` | Update, postpone, reopen or complete | Status is guarded; repeating the same status is 409 (safe), a concurrent change is 409 `invalid_state`. |
| `POST /api/b2c/enquiries/:id/{close,reopen}` | Close or reopen | Close is refused (409) while a reply awaits approval, and the database serialises it against a concurrent submit. |

Error mapping: 400 invalid input, 401 signed out, 403 role or cross-site, 404 not found or other organisation, 409 duplicate or wrong state, 422 claim guard or non-member assignee, 503 migration not applied, 500 logged fault. Full behaviour and limits: `docs/B2C_SALES_AGENT.md`; verification status: `docs/B2C_ACCEPTANCE_REPORT.md`.

### 1.3 B2C Sales Agent route contract (`POST /api/agents/b2c/run`)
Response fields (see `src/types/b2c-agent.ts`): `enquiry`, `intent`, `intentConfidence` (0–1, rule-based, not a model
probability), `preferences`, `recommendations[]`, `draftResponse`, `autoAnswerPermitted`, `escalation`
(`required`, `code`, `reason`, `priority`), `suggestedNextAction` (`owner`: agent or human), `dataSource`
(`prototype_sample_catalogue`, `verified: false`), `messageSent: false`.

Intents: product_recommendation, occasion_style_recommendation, price_enquiry, product_details,
availability_enquiry, purchase_link_request, order_status, return_refund, return_policy_enquiry,
shipping_enquiry, discount_enquiry, complaint, other.

Behaviour guarantees (covered by `tests/b2c-agent.test.ts`, 35 tests):
- Never states live stock, order status, delivery promises, discounts, return terms or purchase links; it says the information is unavailable.
- Escalates order status, refunds/returns of existing orders, complaints, unclear enquiries, missing information and no-match cases to a human.
- Prices are labelled as sample prices. All catalogue products are flagged sample data.
- Deterministic and rule-based: no network or model call, no API key used.

### 1.4 Content & Marketing Agent routes
Body for both routes: `{ "targetType": "product" | "pack", "targetId": string, "audience"?: "everyday" | "college" | "work" | "gifting", "amazonUrl"?: string, "flipkartUrl"?: string }`.
Links must be `https` on Amazon or Flipkart hosts (affiliate short links such as `amzn.to` and `dl.flipkart.com` included); they are used verbatim and never generated.
The draft (`ContentDraft`, `src/types/content-agent.ts`) contains the Instagram caption, hashtags, reel script, ASMR script, three story frames, a Canva brief, the marketplace CTAs, `issues`, `blocked`, `factsUsed`, `published: false` and `status: "ai_generated"`.
Rules enforced in code and covered by `tests/content-agent.test.ts`:
- Drafts are template-generated from the record only. They never state prices, discounts, stock, materials or product claims unless a client-approved claim is on the record (price, discount and stock wording is never allowed, even if "approved").
- Blocked drafts (prohibited wording, invalid link, missing name) cannot be submitted, and an edited preview is re-checked on approval.
- Workflow: `ai_generated` → `pending_review` → `approved` | `rejected`. There is no publish state and no outbound call to Instagram, Amazon, Flipkart or any other platform.
- Editing: a pending draft can be edited in Approvals. The edited text is re-checked on approval, so editing cannot bypass the claim guard (`422` if it now contains prohibited wording).
- Claude drafting is **not implemented** (see "Planned Claude integration" below). The reserved flag `CONTENT_AGENT_USE_CLAUDE` (default `false`) only adds a note to the run response saying drafting is still template-based. No Anthropic key is read and no outbound call is made. The earlier GPT switch was removed.

**Status of the Content agent's integrations**
- *Implemented:* template drafting; Canva design brief as text; claim guard; link allowlist; approval workflow with audit trail; in-memory only.
- *Planned:* Claude drafting and refinement; Canva automation; persistence in Supabase.
- *Requires client access or approval:* Anthropic Console API key and usage billing; verified Canva plan and API/automation capability; approved claims, catalogue and marketplace links.

**Planned Claude integration (design only, not built)**
- A Claude Team subscription is not API access. Live drafting needs an Anthropic Console API key and separate usage billing, which the client must decide on and supply through a secrets manager, never in chat or source.
- Calls stay server-side, inside the content-agent service, selected by `chooseGenerator` in `src/lib/content-agent/config.ts` when the flag is on **and** a key is configured. The browser never sees the key, and the key is never logged or returned in a response.
- Claude output would enter the same pipeline as template output: it is a draft (`status: "ai_generated"`, `published: false`), is scanned by the claim guard and link checks, is blocked if it states a price, discount, stock level or unapproved claim, and then follows pending review, edit, approval. Claude would receive only the product or pack record and approved claims, and would be told not to add facts.
- Claude would not be given any tool or credential able to post, send or publish.
- Canva stays a text brief. Any Canva automation is a separate decision after the client's plan and API access are verified.

## 2. Requested in original brief (needs Cheri & Co. confirmation)
The brief listed `GET/POST/PATCH` endpoints for leads, customers, retailers, conversations, products, content,
Amazon insights, tasks, approvals (approve/reject), agent status/activity and reports. The implemented set above
covers the reads; gaps are in §3.

## 3. Gaps vs. the original brief
- No `POST`/`PATCH /api/leads`, no `POST` for customers/retailers/conversations/products.
- No `GET /api/conversations/:id`; no pagination, sorting or filtering parameters (the brief asked for pagination and server-side filtering).
- No `GET /api/agents/runs` or action endpoints; no orchestration.
- No webhook or inbound endpoints (Instagram, Amazon, Flipkart). The Amazon integration (M5) is pull-only and read-only: the app calls Amazon's SP-API on an owner/admin's request; nothing is pushed to Amazon and Amazon calls nothing here.

## 4. Assumptions
1. Auth will use session-based identity so the actor is derived server-side, never from the request body.
2. Endpoints will move behind authorisation by role, with input validated server-side.
3. The service layer remains the only place that changes when moving from mock to a database.

## 4a. Social media demo endpoints (Content & Marketing Agent)
Demo only: every call works on the visitor's private in-memory copy and nothing is posted to any platform.
- `GET /api/social/posts`: sample posts plus the visitor's own.
- `POST /api/social/posts`: create a draft (Instagram, Facebook or LinkedIn). 201, or 400 on invalid input.
- `POST /api/social/posts/:id/edit`: edit a draft or rejected post (409 otherwise).
- `POST /api/social/posts/:id/submit`: queue the post as a pending approval. 422 if the claim guard finds prices, offers or stock claims; 409 unless a draft.
- `POST /api/social/posts/:id/publish`: "simulate publish" an approved post (409 otherwise). Attaches SAMPLE metrics.
- `POST /api/social/assist`: template-based ideas, captions and creative briefs, labelled "DEMO RESPONSE". No AI model is called.
Status follows the linked approval: pending, approved, rejected. Decisions are made through the existing `/api/approvals/:id/:action`.

## 4b. Cross-agent demo endpoints
Demo only. Every call works on the visitor's private in-memory copy. Nothing is sent, posted or changed anywhere.
- `POST /api/agent-actions {agent: b2c|b2b|amazon, ref}`: queues the agent's suggestion in Approvals (201; 409 if already pending; 404 unknown record; 422 if the draft needs a client-approved claim). The text is rebuilt on the server. In the demo it comes from sample records. In a real organisation `b2b` and `b2c` are connected. `b2b`: `ref` is a retailer id and the body is a plain template follow-up email. `b2c` (M4): `ref` is a customer id; the opportunity is recomputed on the server from the customer's saved orders and the body is a generic template, approval type "B2C Follow-up"; 404 unknown or other-organisation customer, 409 when there is no current opportunity, the latest order was returned or cancelled, or there is no usable email or phone. `amazon` answers 404 ("not connected to a data source yet"). Needs `agents:run` (owner, admin, approver, staff).
- `GET /api/b2b/discover`: fixed SAMPLE retailer candidates with rule-based fit scores. `POST {id}` adds one to the visitor's leads and pipeline.
- `GET /api/crm/suggestions`: rule-based next actions. `POST {key}` creates a task from one.
- `GET /api/orchestrator/brief`: cross-agent summary (per-agent headline, pending approvals, recommendations, latest activity). Read-only.

## 5. Open questions
1. Authentication method (email/password, magic link, SSO) and who the first users are.
2. Roles and which actions each may take (e.g. who may approve or reject).
3. Pagination/filter requirements and expected data volumes.
4. Which integrations are real for Cheri & Co. (see `docs/UX_FLOWS.md` §5) and what inbound webhooks they need.
5. Rate limiting and abuse protection requirements for the public deployment.
6. API versioning and whether a public API is ever required.

## 6. Dependencies
Authentication and database decisions (`docs/DATABASE.md`); a staging environment; client-owned accounts for any integration.
Security note: the Next.js version is 16.4.1 (patched for GHSA-673q-mjm6-r5xr, GHSA-2464-fhr4-w9xw, GHSA-p3m5-59mp-jv5r).

## 7. Behaviour in `AUTH_MODE=required` (feature branch)
- **Order of checks:** session (401) then role permission and membership (403) then, for writes, same-origin JSON (403) then input validation (400). The organisation always comes from the verified session, never from the request.
- **Database refusals:** when Row Level Security refuses a write, every write route answers **403** (previously the older routes for tasks, pipeline and approvals answered 500). A clash such as a duplicate SKU or a foreign key to another organisation answers **409**. Any other database failure is a 500.
- **Complete lists:** collection reads fetch every row in pages of 1000, so a response is never silently cut at the API's row limit. A single list above 10,000 rows returns an error rather than an incomplete list. The agent activity feed is intentionally the latest 50 entries only.
- **Tasks:** `PATCH /api/tasks/:id` with `assignee` answers **409** for a real organisation (assignees are not stored yet). `due: "Postponed +1 day"` with `status: "postponed"` moves the stored due date one day later. A new live task has no assignee ("Unassigned"); the `assignee` field in `POST /api/tasks` is used by the demo only.
- **Content approval:** a post is shown as approved or rejected only when an approval whose meta names that post (`meta.postId`, written at submit) says so. A status or `approval_id` written directly to the table is not believed.
- **Connected resources:** tasks, approvals, audit, activity, customers, retailers, leads, products, content posts, orders and the Sales report. `GET /api/conversations` and `GET /api/amazon/insights` return empty arrays/objects for a real organisation; `POST /api/agents/b2c/run` answers 501; `POST /api/b2b/discover` answers 404 ("not connected"); `POST /api/agent-actions` works for `b2b` and `b2c` (see above) and answers 404 for `amazon`.
