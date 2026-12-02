# B2C development database and browser verification: offline plan

Status: **plan only. Nothing in this document has been run.** No database was contacted, no credential was read or used, no migration was applied, nothing was committed or pushed.

## 0. Ground rules (from the owner)

- Project `ciodkacwdbktuimriuss` is **unclassified** (not confirmed as development, staging or production). It is **not touched**: no connection, no read, no backup, no migration, no settings change. It stays off limits until the owner states its environment and ownership in writing.
- All testing happens in a **new, separate, empty development Supabase project** created by the owner.
- The owner approves, in chat: (a) the target project reference, (b) the exact apply order below, (c) any database setting change, before each is done.
- `.env.local` currently points at the unclassified project. It must **not** be used for this work. See section 4 for how to point the app at the new project without touching it.

## 1. Review of the 11 migrations

All are forward-only, with no data rewritten. The only statement-level `drop` in the 11 files is `drop function if exists public.create_b2c_enquiry(uuid, text, uuid, uuid, text, text)` in `20261120` (it replaces the 6-argument function with a 7-argument one). The other occurrences of the word "drop" are inside comments or text.

| # | File | What it adds | Depends on | Needed for B2C screens? |
|---|---|---|---|---|
| 1 | `20261101000000_foundation` | `private` schema; organizations, memberships, profiles, products, customers, retailers, leads, orders, tasks, content_items, approvals, audit_log, agent_activity; RLS and role helpers (`private.is_member/can_write/can_decide/is_admin/role_in/shares_org`), `public.decide_approval`, append-only triggers, `on_auth_user_created` trigger on `auth.users` | Supabase `auth` schema | **Yes** (everything) |
| 2 | `20261111000000_amazon_intelligence` | 8 Amazon tables, insight guard | #1 | No (parked agent) |
| 3 | `20261112000000_revoke_rls_auto_enable_execute` | Revokes EXECUTE on `public.rls_auto_enable()`; does nothing if that function is absent. **Raises an exception unless run as `postgres` and the function is owned by `postgres`.** | Supabase's "automatically enable RLS" feature (hosted-only) | No. It is a hardening step; on a fresh project it is a no-op or must be run as `postgres` in the SQL editor |
| 4 | `20261113000000_product_description_image` | `products.description`, `products.image_url` | #1 | **Yes**: the app reads these columns, so Products errors without it |
| 5 | `20261114000000_b2c_enquiries` | `enquiries`, `enquiry_messages`, guards and triggers, `create_b2c_enquiry`, `submit_b2c_reply`, `b2c_reply_sync` trigger on `approvals` | #1 (customers, products, approvals, tasks, agent_activity) | **Yes** |
| 6 | `20261115000000_b2b_lead_integrity` | `leads.source/lost_reason`, `lead_stage_history`, `leads` guards, `create_retailer_with_lead` | #1 only | No (B2B). Independent of #5 |
| 7 | `20261116000000_b2b_lead_tasks` | `tasks.lead_id/trigger_key/description`, `tasks_lead_guard` and a unique index | #6 | No. **But it adds a trigger/index on `tasks`, which B2C follow-ups also use** (see risk R2) |
| 8 | `20261117000000_b2b_lead_activities` | `lead_activities` | #6 | No |
| 9 | `20261118000000_b2b_sales_report` | `b2b_sales_report()` function | #6, #7, #8 | No |
| 10 | `20261119000000_b2b_won_handoff` | `lead_handoffs`, unique `(org_id,id)` on `orders`, handoff functions | #6 | No |
| 11 | `20261120000000_b2c_reliability` | `create_b2c_enquiry(..., p_customer jsonb)` (find-or-create customer under advisory locks), `tasks_guard_b2c` trigger, `tasks_one_open_b2c` unique index (one open follow-up per enquiry) | #5 | **Yes** |

### Dependency graph

```
#1 foundation
 ├─ #2 amazon          (independent)
 ├─ #3 rls_auto_enable (independent, environment-specific)
 ├─ #4 product columns
 ├─ #5 b2c_enquiries ── #11 b2c_reliability
 └─ #6 b2b_integrity ─┬─ #7 b2b_tasks ─┐
                      ├─ #8 activities ─┼─ #9 sales_report
                      └─ #10 won_handoff
```

### Recommended order for a new development project

Strict numeric (timestamp) order is the safe default and is what `supabase db push` would use: **1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11**. All 11 are consistent with that order.

Minimum set for the B2C screens: **1, 4, 5, 11**. Recommendation: apply **all 11 in timestamp order** instead, for two reasons:
1. The app's live code paths read B2B and Amazon objects too (the dashboard and Orchestrator call B2B and Amazon summaries; each degrades to "not set up" if its table is missing, but then those states, not data, are what gets tested).
2. #7 changes `tasks`, and #11 adds a task trigger/index that interacts with it. Testing B2C follow-ups **without** #7 would not match the order they will eventually be applied in. (R2.)

Alternative: apply only 1, 4, 5, 11 first (smallest change, B2C only), then add 2 and 6 to 10 later and re-run the follow-up tests. Owner's choice.

## 2. Risks found while reading

| ID | Risk | Mitigation |
|---|---|---|
| R1 | #3 aborts with an exception unless run as `postgres` and the function exists and is `postgres`-owned. A plain migration runner may fail here | On a fresh project the function exists only if "automatically enable RLS" is on. Apply #3 in the SQL editor (runs as `postgres`) or skip it on dev. Record what was done. |
| R2 | #7 and #11 both put triggers/indexes on `tasks`. Order matters and they are unproven together on a hosted Postgres | Apply #7 before #11 (timestamp order) and include a combined B2B-lead-task plus B2C-follow-up test in the browser plan (T-14) |
| R3 | #1's header and `docs/` say the foundation was designed for project `ciodkacwdbktuimriuss`, so running the migration "set" there would be a second apply if any part is already present. The 11 files have no `if not exists` on most tables | Never run these against an unknown project. On the new dev project, the schema is empty so a first apply is clean |
| R4 | 6 of the 11 migrations (#6 to #11) are untracked in git. A teammate or CI would not have them | Informational. Do not commit without the owner's instruction |
| R5 | `.env.local` holds the unclassified project's URL and a test login. If `next dev` is started from the repo as it is, the app **would connect to that project** | Section 4: never start the app until `.env.local` has been replaced (by the owner) or an alternate env file has been chosen |
| R6 | Supabase CLI is installed (v2.107.0) but Docker is not, and the repo has no `supabase/config.toml`; `supabase db push` also needs a login and a database password | Use the SQL editor for the new project (the migrations' own headers say "the owner applies it in the SQL Editor"), or link the CLI with the owner's approval |
| R7 | Role and isolation tests need several users. The deployment doc deliberately used one staging account | In the new dev project only, create synthetic users (section 3, step 6). Never in an unclassified or production project |

## 3. Migration checklist for the NEW development project

Every item needs the owner's approval before it is done. Items marked (O) are the owner's to do.

1. (O) Create a new Supabase project named clearly as development (for example `cheri-dev`). Free plan is fine. Note the project ref. **Give me the ref in chat; do not paste keys in chat.**
2. (O) Authentication settings on that project: email sign-ups off (users are created by the owner), email confirmation as preferred. Exposed schemas: `public` only (the `private` schema must not be exposed). *Any settings change is made by the owner or only after explicit approval.*
3. (O or approved) Confirm the project is empty: no tables in `public`, no rows in `auth.users`. Nothing to back up on a new empty project. Record "empty at start".
4. Owner confirms the apply method: SQL editor (recommended) or CLI link.
5. Apply migrations in the agreed order, **one at a time**, stopping on the first error. After each: record success and run its check.

   | After | Check |
   |---|---|
   | 1 | Tables exist; RLS enabled on each (`select relname, relrowsecurity from pg_class …`); `private` schema not exposed |
   | 4 | `products` has `description`, `image_url` |
   | 5 | `enquiries`, `enquiry_messages` exist; functions `create_b2c_enquiry`, `submit_b2c_reply` exist; trigger `b2c_reply_sync` on `approvals` |
   | 11 | `create_b2c_enquiry` has 7 arguments; no 6-argument overload remains; index `tasks_one_open_b2c_followup`; trigger `tasks_guard_b2c_followup` |
   | 6 to 10 | Tables/columns/functions named in section 1 exist |

6. Create synthetic test data (all clearly fake, prefix `DEVTEST`), via SQL editor as admin:
   - Two organisations: `DEVTEST Org A`, `DEVTEST Org B`.
   - Auth users (invited or created in the dashboard by the owner; I never see passwords): `owner-a`, `admin-a`, `approver-a`, `staff-a`, `viewer-a` (all in Org A, matching roles) and `owner-b` (Org B).
   - `memberships` rows for each. A few `DEVTEST` customers and products in each org, **including one customer in Org B with the same email as one in Org A** (isolation test).
   - Credentials go in an env file the owner creates; they are not stored in the repo, not echoed and not pasted in chat.
7. Run `docs/rls_live_check.sql` on the new project. It is a script that builds its own throwaway organisations and users inside a transaction and ends in ROLLBACK, so it must be pasted and run as one whole file (its header says so). Its header names project `ciodkacwdbktuimriuss`, so it must be reviewed for that text and never run against that project. I would read it first and tell you what it does before you run it.

**Rollback:** a new dev project has nothing to preserve, so the rollback for any failed step is to drop the project and start again (or restore the empty state). No down-migrations exist (forward-only).

## 4. Pointing the app at the new project safely

- The owner creates `D:\cheri-and-co\.env.development.local` (or replaces `.env.local`) with the **new** project's URL and anon key, `AUTH_MODE=required`, and `AI_ENABLED=false`. Next.js loads `.env.development.local` over `.env.local`, so the unclassified project's values are overridden without being edited or read. I will not read that file's values.
- Leave `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` unset or `AI_ENABLED=false` so drafts come from the deterministic template and **no outbound AI call** is made.
- Before `npm run dev`: I verify the effective Supabase host is the new project's by printing **only the project ref** and comparing it to the one the owner gave me. If it equals `ciodkacwdbktuimriuss`, I do not start the app.
- `SUPABASE_SERVICE_ROLE_KEY` is **not set** for the test run (the app is meant to work with the user session only).

## 5. Browser-testing plan (runs only after sections 3 and 4 are approved and done)

Method: start the dev server, open it in the built-in browser, sign in as each synthetic user (the owner enters or supplies credentials through their own channel; I never type or log a password into chat), use the UI, and record screenshots plus the network log.

Egress check for every test: record the network tab. **Pass criterion for "nothing is sent":** the only requests are to the app's own origin (`/api/b2c/...`) and to the new project's Supabase host. No request to any messaging, email, OpenAI or Anthropic host, and no `mailto:`/`wa.me`/`tel:` navigation.

| ID | Workflow | Steps | Pass when |
|---|---|---|---|
| T-01 | Screen states | Open `/b2c` before and after migrations 5 and 11 | Shows "not set up" without 5, enquiry list with it |
| T-02 | Create enquiry (new customer) | Log an enquiry, channel Email, text, new contact | Enquiry appears in list, status New, one customer created |
| T-03 | Customer matching | Log a second enquiry with the same email/phone/Instagram (different case, spaces, `+91` formatting) | Same customer reused; customer count unchanged |
| T-04 | Conversation history | Open the enquiry | Messages labelled Customer/Team/Template draft with states, in order |
| T-05 | Reply drafting | Draft a reply (AI off) | Template draft appears, no external call |
| T-06 | Edit then submit | Edit wording, Save, Send to Approvals | Status Awaiting approval; an Approvals row exists with the saved text; draft is locked |
| T-07 | Approve | As approver, approve in Approvals | Enquiry shows Approved; no message delivered anywhere |
| T-08 | Reject, rework | Reject another draft; edit; resubmit | Back to Draft ready, then Awaiting approval |
| T-09 | Record sent | "I sent this outside the app" | Status Replied; wording says recorded, not delivered |
| T-10 | Follow-ups | Add, postpone, mark done, reopen; try a second open one | One open at a time; second refused with the server's message; task appears in Tasks linking to the enquiry |
| T-11 | Close / reopen | Close, check controls, reopen | Closed shows Reopen only; reopen restores controls |
| T-12 | Dashboard and Orchestrator counts | Compare the card and the Orchestrator line with the list | Numbers match the list; overdue follows the UTC-date rule |
| T-13 | Claim-guard / complaint | Enquiry text about a refund or complaint | "A person must handle this", holding reply, no AI call |
| T-14 | Tasks interaction (R2) | Create a B2B lead task and a B2C follow-up | Both work; no trigger conflict |
| T-15 | Roles | As viewer: all readable, no write controls, API write returns 403. Staff: can log, draft, submit, cannot approve. Approver/admin/owner: can approve | Matches `can()` table in `src/lib/auth/roles.ts` |
| T-16 | Organisation isolation | As owner-b: Org A's enquiries, customers and tasks are absent; open an Org A enquiry URL directly; call an Org A id through the API | List empty/own only; direct URL shows "Enquiry not found"; API returns 404 |
| T-17 | Unauthenticated | Visit `/b2c` and `/api/b2c/enquiries` signed out | Redirect / 401, no data |
| T-18 | Duplicate submission | Double-click Log enquiry; open the same enquiry in two tabs and submit twice | One enquiry; second action refused cleanly |
| T-19 | No external sending | Review network log across T-02 to T-13 | Only app origin and the dev Supabase host |
| T-20 | Demo path | Sign out and run the sample demo | Unchanged sample screens |

Evidence kept for the report: screenshot per test, redacted network summaries, and the SQL check outputs. No personal or real customer data is used.

## 6. What is needed to create the development Supabase project

From the owner:
1. A Supabase account/organisation permitted to create a project, and a decision on plan (Free is sufficient; Free projects pause after a week of inactivity).
2. A name and region (any, development only).
3. The new project's **reference** (the subdomain of its URL) shared in chat. Keys are entered by the owner directly into `.env.development.local`, never in chat.
4. Written confirmation that it is a development project with no real data.
5. Written approval of: the migration order (section 1), the apply method (SQL editor or CLI link, which needs the database password and a CLI login), the auth settings (section 3, step 2) and the test users to create.
6. Test users: five emails the owner controls (or `+aliases` of one mailbox) and a password the owner sets, plus one more for Org B.

From me, once approved: the exact SQL to run in order (the files already in `supabase/migrations/`, unmodified), the verification queries, the seed SQL for the two organisations and memberships, and the test execution and report.

Not needed: Docker (only for a local Supabase stack, a possible alternative later), the service-role key, any OpenAI/Anthropic key, any messaging or email account.

## 7. Report template (filled in after testing)

Passed / Failed / Untested, one line each for T-01 to T-20, with the evidence reference. Anything not run is listed as **Untested** with the reason; nothing is reported as passed without evidence.
