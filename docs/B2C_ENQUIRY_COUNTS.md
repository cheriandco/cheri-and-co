# B2C enquiry counts on the dashboard and in the Orchestrator

Status: built and tested locally. **No migration, no new API route, no new permission, no new table or column.** Not committed. Live organisations only; the public sample demo's dashboard and Orchestrator are unchanged. It reads what the B2C backend already stores (`docs/B2C_SALES_AGENT.md`), so until that backend's two migrations are applied to a database it shows an honest "not set up" state.

**Counts only.** The Orchestrator reports; it creates no task, approval, recommendation or record, and the app still never sends a message to a customer.

## What changed

| Item | Behaviour |
|---|---|
| Dashboard card "Customer enquiries" (live only) | Need a person, awaiting approval, follow-ups overdue; the six statuses; open follow-ups; and a link to the enquiry that has waited longest for a person. States for not set up, unavailable and no enquiries. |
| Orchestrator B2C line | Now states what was read about enquiries, then the existing sentence about follow-up opportunities, e.g. `2 enquiries need a person (1 new, 0 to review, 1 approved to send), 1 awaiting approval. 0 customer follow-up opportunities to review`. |

## Definitions (also in `src/lib/b2c-summary.ts`)

- **Needing a person** = status *new* (no reply yet) + *draft ready* (a draft to review, or a rejected reply to rework) + *approved* (approved, waiting for a person to send it and record that). Each is a step only a person can take.
- **Awaiting approval** = the reply is with an approver. It is waiting on someone else, so it is counted apart and is never "needing a person".
- *Replied* and *closed* are finished from the team's side and are not open.
- **Longest waiting** = among the "needing a person" enquiries, the one with the oldest last activity (ties by id). Never an enquiry awaiting approval, replied or closed.
- **Overdue follow-up** = an open B2C follow-up whose due **date (UTC)** is before today's date (UTC). Due today is not overdue; an undated one is never overdue.
- "Approved" means an approver approved the wording; "replied" is a person's own record. Neither means a message was delivered, and no sentence on these surfaces says so.

## Data flow

```
dashboard / brief -> getB2cEnquirySummary()                      (src/services/b2c-summary.ts, React cache: one read per request)
   -> listEnquiries({limit: 100, offset})  up to 5 pages = 500    (the existing B2C service: user session, RLS, org from the session)
   -> one read of tasks (source "B2C enquiry", status open)       (org filter; failure leaves the follow-up figures out)
   -> pure functions: summarizeEnquiries / b2cEnquiryHeadline     (src/lib/b2c-summary.ts)
```

Fields read: `enquiries` (id, status, subject, last_message_at, via the existing list function) and `tasks.due_at` for open B2C follow-ups. Nothing else. The count is capped at 500 enquiries; beyond that every figure says "at least".

## Failure states

| Situation | Dashboard card | Orchestrator line |
|---|---|---|
| Enquiry migration not applied | "Enquiries are not set up in this database yet" | "Customer enquiries are not set up in this database yet. <opportunities sentence>" |
| Any other read failure | "Enquiries are unavailable right now" (the database's words are never shown) | "Customer enquiries are unavailable right now. <opportunities sentence>" |
| No enquiry logged | "No enquiries logged yet" | "No customer enquiries logged yet. <opportunities sentence>" |
| Follow-ups unreadable | counts shown, follow-up figure shows "–" | counts only |
| Demo organisation | no card; sample dashboard | unchanged sample line |

A failed read can never take the dashboard or the brief down: it becomes a state.

## Files

Created: `src/lib/b2c-summary.ts` (pure), `src/services/b2c-summary.ts` (read-only), `src/components/b2c-enquiry-card.tsx`, `tests/b2c-enquiry-counts.test.ts` (22 tests), this document.
Modified: `src/types/index.ts` (optional `DashboardSummary.b2cLive`), `src/services/index.ts` (live dashboard and `liveBrief` only), `src/app/(app)/dashboard/page.tsx` (one line), `tests/m4-api.test.ts` (one assertion, see below).

One existing assertion changed on purpose: `tests/m4-api.test.ts` expected the Orchestrator's B2C line to be exactly "2 customer follow-up opportunities to review". The line now begins with the enquiry sentence, so the assertion is anchored to the opportunities sentence at the end of the line (the enquiry sentence has its own tests).

## Tests and what they prove

`tests/b2c-enquiry-counts.test.ts`: the counting rules, the headline wording in every state, the read-only service (organisation isolation for enquiries and follow-ups, paging past 100 rows, the 500-row limit saying "at least", each failure as a state, demo untouched, no write, no database function and no outbound request), the dashboard and brief wiring (including that a failed read cannot take either down and that nothing is written), the card markup, and a source guard. Mutation checks confirmed that counting due-today as overdue, counting awaiting-approval as needing a person, and dropping the organisation filter on the follow-up read each fail the tests. These use a recording fake client: they prove application logic, **not RLS or the hosted database**, and the card has **not been looked at in a browser**.

## Known limitations

- Not verified against a hosted database or viewed in a browser (the enquiry migrations are not applied anywhere).
- Up to 5 sequential reads of 100 rows for a large organisation; a database-side `GROUP BY` function would be cheaper at scale, but it would need a migration, so it was not added.
- "Overdue" uses UTC dates. A follow-up due today in India can read as due a few hours earlier or later than local midnight.
- Recommendations built from these counts are described in `docs/ORCHESTRATOR_RECOMMENDATIONS.md`. The summary also carries `readyToBuy` (how many enquiries needing a person read as ready to buy), used only by those recommendations.

## Update: pending follow-ups (cross-agent audit)

B2C follow-up counts now include **postponed** follow-ups (pending = open or postponed), and "overdue" uses the shared rule in `src/lib/overdue.ts`: the due date (UTC) is before today's UTC date. A follow-up due today is not overdue.
