# B2C Sales Agent: enquiry screens (milestone B2C-UI)

Status: built and tested locally. **No migration, no new API route, no new permission.** Not committed. Live organisations only; the public sample demo's B2C screen is unchanged. These screens sit on the frozen B2C backend (`docs/B2C_SALES_AGENT.md`), so until its two migrations are applied to a database, every screen says "not set up yet" instead of showing data.

**Nothing on these screens sends a message to a customer.** "Approved" means an approver approved the wording. "Recorded as sent" is only a person's note that they sent it outside the app. No WhatsApp, SMS, email or Instagram integration exists or was added.

## Screens (`/b2c`, live organisations)

| Screen | Where | What it does |
|---|---|---|
| Enquiries tab (default) | `/b2c` | "Log an enquiry" form (channel, what the customer wrote, optional customer: an existing one is matched by email, phone or Instagram, otherwise one is added). Status filter (All, New, Draft ready, Awaiting approval, Approved, Replied, Closed) and paging of 25, kept in the URL. Each row shows the subject, customer, channel, last activity and status. |
| Enquiry | `/b2c?enquiry=<id>` | The conversation (each message labelled Customer, Team, Template draft or AI draft, with its state), the next-step sentence, the reply panel, matching products, follow-ups, history, and Close/Reopen. This URL is also what follow-up tasks already link to (`related_ref`), so a task opens the enquiry. |
| Follow-up opportunities tab | `/b2c?tab=opportunities` | The existing M4 screen, unchanged and moved to a tab. |

## What each state offers (rules in `src/lib/b2c-ui.ts`, tested)

| Reply state | Offered |
|---|---|
| none | Draft a reply |
| draft | Edit and Save wording; Send to Approvals (only after the edit is saved, so the approver sees the saved text); Replace the draft with a new one |
| pending approval | A link to Approvals only. No edit, no new draft, no close |
| approved | "I sent this reply outside the app" (records it); a new draft |
| rejected | Edit (saving turns it back into a draft); or draft a new one |
| sent (recorded) | Nothing; a new draft |
| enquiry closed | Reopen only. Nothing that changes the reply or follow-ups |
| viewer role | Everything readable; no control that writes |

The server still decides everything (state guards live in the database; roles in `can()`); the screens only decide what to offer and show the server's own words when it refuses (claim-guard issues, "a follow-up is already open", 403, 503).

Follow-ups: one open at a time. Mark done, postpone to a date, reopen a closed one, add a new one (date, reason, priority). A follow-up is a to-do; nothing is scheduled or sent.

Matching products: deterministic catalogue matches with the reasons and what the record is missing. A complaint, refund or order-status enquiry shows "a person must handle this", gets a holding reply and never an AI call (existing backend rule).

## Files

Created: `src/lib/b2c-ui.ts` (pure rules and wording), `src/services/b2c-view.ts` (read-only data wrapper: every failure becomes a state), `src/components/enquiry-panels.tsx` (client: log form, workspace, reply, products, follow-ups), `tests/b2c-screens.test.ts` (29 tests), this document.
Modified: `src/app/(app)/b2c/page.tsx` (live branch only; the demo branch is untouched), `src/components/lead-panels.tsx` (one word: `api` is now exported so both screens share one fetch helper).

## States the page shows

| Situation | What the person sees |
|---|---|
| Enquiry migration not applied | "Enquiries are not set up yet" with what to apply |
| Any other read failure | "Unavailable right now" (the database's words are never shown) |
| No enquiries / none with this status | An empty state, and a pointer to the form for writers |
| Enquiry not found, other organisation's, or a malformed id | "Enquiry not found" |
| Customer lookup fails | The list still shows; the name is left out |

## Tests and what they prove

`tests/b2c-screens.test.ts`: the rules for every reply and enquiry state, the markup for each state (including viewer, closed, pending, approved, rejected, sent), HTML escaping of customer text, the data wrapper (organisation isolation, filter and paging, each failure as a state, demo untouched, read-only: no write, no database function, no outbound request), and a source guard (the screens call only `/api/b2c/enquiries…` and contain no delivery channel). Mutation checks confirmed that breaking the submit rule or the pending-draft rule fails the tests.

These prove what is offered and worded in each state. **There is no browser DOM in this test setup**, so a click, a form submit and the redirect after saving are not exercised, and the screens have **not been looked at in a browser** (a live organisation needs a database with the migrations applied; none is available). They are also **not verified against the hosted database**.

## Known limitations

- Not viewed in a browser; not verified against a hosted database (see above). First real use should be a development project with synthetic enquiries.
- The log form does not offer a product picker; a product can still be pinned through "Draft about this" after "Show matching products".
- The customer list used for names is read in full (as the Customers page does); fine for a small business, to be revisited if customers grow into the thousands.
- The Tasks page does not know the one-open-follow-up rule in advance; a reopen the database refuses is shown as "This enquiry already has an open follow-up. Complete or close that one first" (409). Verified with the fake client only.
- Enquiry counts on the dashboard and in the Orchestrator are described in `docs/B2C_ENQUIRY_COUNTS.md`.
- Live AI drafting has never been called; with AI off (the default) drafts come from the deterministic template.

## Reading what the customer asked and the "Ready to buy" badge (added after the first screens commit; within B2C scope)

- **Enquiry page:** a panel "What the customer is asking" shows the kind of enquiry (product enquiry, comparing, ready to buy, general, needs a person) and four requirements: type of jewellery, style, occasion and budget. Anything the customer did not say is shown as "Not stated yet"; it is never guessed or filled in. Files: `src/lib/b2c-requirements.ts` (pure), `src/components/enquiry-reading.tsx`.
- **Enquiry list:** a "Ready to buy" badge appears on a row only when the customer's own wording says they are ready to buy. It is read from the inbound messages of the listed enquiries in one batched read (`readyToBuy` in `src/services/b2c-view.ts`); a failed read just shows no badges.
- It uses the same closed-vocabulary rules as the reply drafting, so what is shown cannot drift from what is drafted. **Nothing is stored, scored or predicted, nothing is sent**, and no workflow was added. Tests: `tests/b2c-requirements.test.ts` (11) and two additions to `tests/b2c-screens.test.ts`.
- Limits: it can miss unusual phrasing; not viewed in a browser.
