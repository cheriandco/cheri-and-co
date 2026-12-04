# B2C Sales Agent: acceptance and verification report (freeze round)

Date: 2026-11-18. Repository: `D:\cheri-and-co`, branch `feature/client-delivery`. Nothing in this round is committed, pushed, deployed or applied to any hosted database.

## 0. Scope mismatch the reader must know

The request named `D:\broko-dashboard` and the development project `broko-dev` (`olngcbgkxbceqpikcyxk`). The B2C Sales Agent does **not** exist there; it lives in the Cheri & Co. repository above, whose Supabase project is `ciodkacwdbktuimriuss`. There are no credentials for that project on this machine, and the only Supabase login present belongs to a different account. The B2C migrations were therefore **not applied anywhere**, and `broko-dev` was never touched. Hosted verification is **BLOCKED**, not skipped silently.

## 1. Evidence classes

| Class | Meaning | Where |
|---|---|---|
| **MOCKED** | Route and service code against an in-memory fake Supabase (it emulates the database functions; the SQL itself is not run) | `tests/b2c-enquiries.test.ts` (115 tests), `tests/b2c-agent.test.ts` |
| **DB (PGlite)** | The real migration SQL in an in-process Postgres, single connection | `tests/b2c-enquiry-db.test.ts` (71), `tests/b2c-reliability-db.test.ts` (20), `tests/rls.test.ts` |
| **REAL-PG** | The real migration SQL on a disposable PostgreSQL 18 server, many independent connections (needs `CHERI_PG_MODULES`; skipped otherwise) | `tests/b2c-enquiry-concurrency.test.ts` (18) |
| **HOSTED** | Applied to a real Supabase dev project | none: BLOCKED |

## 2. Checklist

Legend: PASS (verified by the stated evidence), PARTIAL, BLOCKED, NOT IMPLEMENTED.

| # | Area | Status | Evidence and caveats |
|---|---|---|---|
| A | Enquiry intake: validation, channels, source/status/timestamps, errors, org/customer association | PASS | MOCKED (input validation, every channel, 400/403/404/409/422/503 mapping) + DB (status derivation, guards, `created_by`, `updated_at`) |
| B1 | Customer matching: email, Instagram, phone; no false matches; org-scoped; never overwrite | PASS | DB: `b2c-reliability-db` (case, `@`, formatting, national vs international, different country codes not merged, email beats phone, fill-blank only, other org untouched) |
| B2 | Concurrent customer creation | PASS (REAL-PG) | 6 racers x 6 rounds, one customer each; mixed phone spellings; cross-org; rollback under load. Limit: an email-only and a phone-only request share no identifier and are not recognised as one person (documented) |
| B3 | Phone normalisation keeps country codes | PASS | DB + MOCKED. Rule documented in `B2C_SALES_AGENT.md` |
| C | Duplicate protection (10 min; org/customer/channel/message; returns existing id; not application-only) | PASS | DB function under advisory lock; REAL-PG: 6 simultaneous identical requests give one enquiry, one message, one id; new-customer variant; window edges at 9m30s and 10m30s; other channel/customer/org not a duplicate; MOCKED: 409 with `existingId` |
| D | Grounded recommendations, image URLs, honest gaps | PASS | MOCKED (no DB involvement; products table read only) |
| E | Scenarios: product enquiry, comparison, purchase intent, general, needs human | PASS | MOCKED: each scenario's reply and the `needsHuman`/`humanReason` hand-off; `needs_human` never calls AI |
| F | AI off by default, deterministic fallback, no unsupported claims, PII, provider errors/timeouts/malformed output, never auto-send | PASS (MOCKED transport) / NOT VERIFIED live | Fake transport: off, no key, refusal, network error, **timeout**, malformed/empty/array/oversized/non-JSON output, claim guard, PII redaction. **No live OpenAI call was made** (not approved) |
| G | History and messages: pagination, stable order, approval status, boundaries, safe missing ids | PASS | MOCKED (paging, ordering, malformed ids, other org 404) |
| H | Follow-ups: create/update/postpone/complete/reopen, transitions, ownership, no duplicate open, safe repeat, concurrency | PASS | MOCKED (service rules, friendly errors) + DB (unique index, cannot be re-pointed) + REAL-PG (6 simultaneous creates: one wins, rest 23505; racing completes change once; racing reopens leave one open; concurrent edits stay valid) |
| I | Lifecycle: close/reopen, close blocked while reply awaits approval, state on reopen, permissions | PASS | DB + MOCKED; REAL-PG found and fixed a real race (close vs submit could leave "closed with a pending reply"); now passes 8 racing rounds |
| J | Approval/communication safety | PASS | No send code exists in the B2C path; `mark-sent` records a human action; DB test of the legitimate flow; REAL-PG: simultaneous submits give exactly one approval; submit vs edit never approves different text. Approval Centre unchanged |
| K | Permissions: owner/admin, staff, viewer, signed-out, other-org | PASS | MOCKED: every route for viewer (403), signed-out (401, nothing written), other org (404); DB/RLS: viewer, stranger and signed-out refused by the database; REAL-PG: viewer and stranger racing with staff change nothing |
| DB-1 | Migration reviewed (tables, FKs, indexes, uniqueness, RLS, safety) | PASS (reviewed and tested locally) | Two migrations; only the reliability one is new this round |
| DB-2 | Migration applied to development project and schema verified | **BLOCKED** | See section 0 |
| E2E | End-to-end on a hosted dev project with synthetic data | **NOT VERIFIED** | Blocked by DB-2. The same chain is covered locally in pieces (MOCKED route flow; REAL-PG database functions); that is not a substitute for a hosted run |
| UI | B2C screens | NOT IMPLEMENTED | Out of scope by design (a separate design resource owns it) |
| AI-live | A live provider call | NOT VERIFIED | Not approved; AI stays off |

## 3. Defects found and fixed in this round

1. **Customer creation was not concurrency-safe** (application find, then insert, after the enquiry). Now one transaction in `create_b2c_enquiry` under advisory locks.
2. **Phone matching** used `like '%last4%'` then digit equality, with no country-code rule. Replaced by the documented country-code-aware rule inside the database.
3. **No database guarantee of one open follow-up** per enquiry (only an application query). Added a partial unique index; the service maps the violation to 409.
4. **Close vs submit race** (REAL-PG): closed enquiry with a reply waiting. Fixed by the enquiry row lock in `submit_b2c_reply`; a first attempt (an advisory lock) deadlocked against edits and was rejected by the same test, so lock order is message then enquiry.
5. A follow-up could be re-pointed at another enquiry by a plain update; now blocked by trigger.

## 4. Commands and results (2026-11-18)

Run in `D:\cheri-and-co`:

| Command | Result |
|---|---|
| `npx tsc --noEmit` | PASS (no errors) |
| `npx eslint .` | PASS (no output) |
| `npm run build` | PASS |
| `npx vitest run` (default) | 1370 passed, 32 skipped (the skips are the two real-PostgreSQL files, 30 tests, plus 2 pre-existing), 44 files passed |
| `CHERI_PG_MODULES=<dir with embedded-postgres and pg> npx vitest run` (everything) | **1400 passed, 2 skipped**, 46 files passed |
| `CHERI_PG_MODULES=C:\tmp\epg-cheri npx vitest run tests/b2b-handoff-concurrency.test.ts tests/b2c-enquiry-concurrency.test.ts` | 30 passed (12 B2B + 18 B2C), repeated several times, stable |

`tests/prospecting-guards.test.ts` keeps an explicit list of migration files; the new migration was added to that list (it asserts nothing else about the migration).

## 5. Remaining limitations

- Hosted dev database: not verified (section 0). Needed: the Cheri development project's URL/credentials and an explicit instruction to apply, or the owner running the two migrations in order in the SQL editor of a development project.
- Live AI: not exercised.
- A retry of an already-submitted reply racing the approver's decision on the same message could be a PostgreSQL deadlock victim (retryable error); not reproduced.
- No unique constraint on customer contact details; uniqueness holds for customers created through B2C, not for simultaneous manual entry on the Customers page.
- The Tasks page does not know the one-open-follow-up rule in advance; a refused reopen now shows the correct B2C sentence (409) instead of the B2B lead wording. Verified with the fake client only, not against a database.
- Keyword recommendations only; no semantic search.

## 6. Freeze

The B2C Sales Agent backend is feature-frozen as of this report. Anything further is a defect fix against this checklist, not new scope.
