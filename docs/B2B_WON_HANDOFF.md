# B2B Lead Agent: won lead to customer / order handoff (milestone B-7)

Status: built and tested locally. **One migration, not applied** (`supabase/migrations/20261119000000_b2b_won_handoff.sql`, after the B-1 migration). Live organisations only; the public sample demo is untouched. Not committed.

## How a won lead links to existing records (inspection result)

- `customers` (org-scoped, `unique (org_id, id)`, free-text email / phone / Instagram, **no uniqueness on any contact field**) and `orders` (`customer_id`, `retailer_id`, `channel` includes `b2b`, `status`, `total` default 0, `line_items`) already exist, with composite foreign keys to customers and retailers. Nothing links a retailer or lead to a customer, so **there was nowhere to record the outcome**. No new customer or order table is added.
- Duplicate detection existed only in the CSV importer (email, phone last 10 digits, Instagram handle; name + city when none of those). The handoff reuses exactly those keys, in SQL.
- Creating records reuses the existing tables and their rules (same columns, `channel`, `status` values, totals check). Customer and order readers (`liveCustomer`, `liveOrder`) are reused to display what is linked.
- Permissions follow the existing matrix: reading is every role; the handoff needs `pipeline:write` and `orders:write` (owner, admin, approver, staff). RLS is unchanged on every existing table.
- Approval pattern: the existing approvals queue is for content that may be sent to people. A handoff sends nothing and is a person's own recorded decision, so it uses an explicit person-triggered form (choose, then confirm) and the activity log rather than an approval item.

## Workflow and states

On the lead detail page (`/retailers/:id`), when the lead is **Won**, a "Customer and order handoff" panel appears.

1. **Customer** (needed before an order): link an existing customer the system suggests (same email, phone or Instagram handle; has an order for this retailer; linked before), **or** add a new customer pre-filled from the retailer (the person edits and confirms), **or** decide later. A new customer is refused, not created, if it matches an existing one; the screen then offers to link the match.
2. **Order**: "no order yet", link an existing order of this retailer, add a new order, or decide later.
3. **A new order** is always a B2B order with status `new` for the linked customer and the lead's retailer. It needs an **agreed total above zero typed by the person**. No total, product, quantity, payment or delivery state is ever invented; line items are optional and only what the caller sends. Without a total **no order is created** and the handoff stays pending.

| State | Meaning |
| --- | --- |
| *Not handed off* | no record |
| **Pending** (`customer_not_chosen`) | no customer linked yet |
| **Pending** (`order_not_decided`) | customer linked, order undecided |
| **Pending** (`order_details_missing`) | a new order was asked for without a total |
| **Completed** | a customer is linked AND the order is linked, created, or explicitly "none". Final. |

A handoff **never changes the lead's stage** and writes no stage history. A pending handoff can be finished later by calling again with the missing part (the earlier customer is reused, never duplicated).

## Database (migration `20261119000000_b2b_won_handoff.sql`, not applied)

- `public.lead_handoffs`: at most one **active** row per lead (partial unique index where `voided_at is null`; corrected rows are kept as history) holding only ids: `customer_id` / `customer_origin` (linked|created), `order_id` / `order_origin` (linked|created|none), `status`, `pending_reason`, creator and dates. Composite foreign keys to leads, retailers, customers and orders (so another organisation's record cannot be linked); an order can belong to one active handoff only (partial unique index); a linked customer or order cannot be deleted while linked. RLS: members read; **nobody writes directly**.
- `unique (org_id, id)` on `orders`, required for that composite key (the other tables already have it). Nothing else about `orders` changes.
- `complete_lead_handoff(org, lead, customer jsonb, order jsonb)`: the single atomic, role-checked (`can_write`), idempotent step (SECURITY DEFINER with explicit checks; the organisation comes from the session). Locks the lead row so concurrent calls queue, and takes an organisation-level advisory lock before the duplicate-customer check (see Concurrency). Writes the customer, order, handoff and one `agent_activity` row (the existing activity log) in **one transaction**.
- `lead_handoff_candidates(org, lead)` and `b2b_handoff_summary(org)`: read only, RLS applies, members only.
- **No change to lead behaviour.** The migration adds no trigger on `leads`. The B-1 stage rules apply exactly as before (Won can move to Negotiation or Lost; Lost cannot return to Won).
- Guard trigger on `lead_handoffs`: identity columns and a recorded link never change; a completed handoff never changes, except to be marked corrected (below); a corrected record is frozen; no delete (except when the organisation itself is removed).
- `correct_lead_handoff(org, lead, reason)`: see Correction and recovery.
- Rollback is listed at the top of the migration. Nothing else depends on it.

## Duplicate prevention and idempotency

- **Customers**: a new customer matching an existing one by email, phone (last 10 digits) or Instagram handle (or name + city when there are none of those) raises an error naming the matches and creates nothing.
- **Handoffs**: one per lead (unique key plus the row lock). A **completed** handoff is final: repeating the same request (same link, or a "create" repeat) returns the recorded result with outcome `unchanged` and writes nothing, including no second activity row; a different request is refused (409). "Same request" means the same mode and target: a link must name the same customer / order; a create must carry the same customer name (case and spacing ignored) and, when a total is given, the same total. A create for another customer or total is refused, never answered as if it had been honoured. A **pending** handoff accepts only additions.
- **Orders**: an order can be linked once; a cancelled or returned order, one for another retailer or customer, or another organisation's is refused. The linked order is never edited.
- **Atomicity**: any failure rolls back everything from that call (for example a customer created in the same call does not survive a refused order).

## Correction and recovery (final mechanism)

A handoff is never edited and never deleted. A wrong handoff is fixed by **correcting** it, which is explicit, authorised and recorded:

1. **Who**: owner or admin only (`handoff:correct`, matching the database's `is_admin`). Staff, approvers and viewers cannot, in the API or the database.
2. **How**: `POST /api/b2b/leads/:id/handoff/correct` with `{ "reason": "..." }` (1 to 500 characters, required), or the "Correct this handoff" form on the lead page (reason plus a confirm tick).
3. **What happens**: the active record is marked corrected (`voided_at`, `voided_by`, `void_reason`). Every other column stays identical. The record, its customer and its order are all **kept untouched**; nothing is deleted or rewritten; the lead's stage is not touched. One `agent_activity` row is written with the reason and the person.
4. **Afterwards**: the lead (still Won) and the order are free again, so the correct customer or order can be handed off normally. The corrected record stays visible as history on the lead page. A corrected record is frozen and cannot be corrected twice or edited.
5. **Not built, on purpose**: no un-correct, no delete of a customer or order created by a wrong handoff (that is a separate, deliberate action on the customer / order itself), no bulk correction.

## Won status and handoff status are separate facts

The summary (`b2b_handoff_summary`, shown on the B-6 report page) keeps them apart: `won_leads`, `completed`, `pending`, `awaiting` count leads that are **currently Won**; `handed_off_not_won` counts leads that have an active handoff but have since moved out of Won; `corrected` counts corrections. A won lead is still won whether or not it is handed off, and moving a lead out of Won does not remove its handoff record.

## Concurrency (verified on a real PostgreSQL)

`tests/b2b-handoff-concurrency.test.ts` starts a disposable PostgreSQL 18 server (the `embedded-postgres` package, 127.0.0.1 only, temporary directory, deleted afterwards) and opens many independent connections, each its own backend process and transaction. It never touches Supabase. The packages are **not** project dependencies; to run it:

```
mkdir <dir> && cd <dir> && npm init -y && npm i embedded-postgres pg
CHERI_PG_MODULES=<dir> npx vitest run tests/b2b-handoff-concurrency.test.ts
```

Without `CHERI_PG_MODULES` the file is skipped (the rest of the suite needs nothing extra). Results, each repeated over 8 rounds with 6 simultaneous connections:

| Scenario | Result |
| --- | --- |
| 1. Identical handoffs for one lead | exactly one writes (`created`), the rest return it (`unchanged`); 1 customer, 1 order, 1 handoff, 1 activity row |
| 2. Different customer links, one lead | exactly one wins; the others are refused; the record names the winner |
| 3. Different order links, one lead; one order raced by two leads | one winner each time; an order is linked at most once |
| 4. Valid and invalid requests racing | the valid one completes; invalid ones fail whole; failed calls leave no customer behind |
| 5. Rollback after customer creation | client ROLLBACK, a later failing statement and a dropped connection all leave nothing; uncommitted work is invisible to other sessions |
| Blocking | a second call is observed waiting on the first one's lock, then returns the same record |
| 6. Retry after completion | sequential and concurrent retries change nothing; a different request is refused |
| 7. Cross-organisation | legitimate calls in both organisations succeed; every cross-organisation attempt is refused; no cross-organisation link exists |
| 8. Same customer from different leads | exactly one customer for the same email, phone, or name + city |
| 9. Correction races | two corrections correct once; a correction racing handoffs never leaves two active handoffs |

**Two real defects were found by this test and fixed in the migration:**

- *Duplicate customers across leads.* The duplicate check was read-then-insert, and the lead-row lock only serialises calls for the same lead, so six different leads creating the same customer at once all succeeded (6 customers). Fixed with a transaction-scoped advisory lock per organisation taken before the duplicate check. Lock order is always lead row, advisory lock, order row, so it cannot deadlock.
- *Misleading "unchanged".* A retry that said "create" but described a different customer or total was answered as the earlier success. It is now refused (see Duplicate prevention).

## API and UI

- `GET /api/b2b/leads/:id/handoff`, `POST /api/b2b/leads/:id/handoff`, `POST /api/b2b/leads/:id/handoff/correct` (see `docs/API.md`). `503` until the migration is applied; `404` in the sample demo or for another organisation's lead.
- `HandoffPanel` (`src/components/handoff-panel.tsx`) in the existing lead workspace, same design components. It shows the status, the linked customer (link to the customer page), the linked order (total, status, date, where it came from), the handoff date, and plain-language text for what is missing. A viewer sees the state but no form.
- Customer page: a "From B2B leads" card lists the won leads handed off to that customer (read only).
- Reports and Orchestrator: the B-6 report page shows a separate "Won leads and customer handoff" section (won, handed off, awaiting or pending) from `b2b_handoff_summary`. **B-6 conversion definitions are unchanged**: a won lead is still a won lead whether or not it is handed off. The Orchestrator brief's B2B line adds "N won leads awaiting a customer handoff"; it only reports, and **never creates a customer or order**.

## Limitations

- Not applied to any hosted database; verified against the migration SQL in PGlite and, for concurrency, a disposable local PostgreSQL 18. Supabase runs a different PostgreSQL build and its pooler is not exercised.
- Matching is by email, phone and Instagram handle only. Name-only matching is used only to stop a duplicate being created, never to suggest a link.
- Totals are in the organisation's single currency (the orders table has no currency column).
- Customer creation by the **normal customers API or CSV import** is not serialised against the handoff's advisory lock, and `customers` has no unique constraint on email or phone, so those paths can still create duplicates concurrently. This predates B-7 and is not changed here.
- Correction frees the lead for a new handoff but does not delete the wrongly created customer or order; removing them is a separate action.
- A retailer with several leads is handed off per lead; an order links to one handoff.
- No customer merge, no editing of a linked order, no accounting, ledger or GST, no messages.
