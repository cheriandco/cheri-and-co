# B2B Lead Agent: data integrity foundation (milestone B-1)

Status: approved by the owner (matrix, write-once source, the seven source values, NULL for historical leads, `manual` default for hand-entered leads); built and tested locally. The migration `supabase/migrations/20261115000000_b2b_lead_integrity.sql` is **NOT applied** to the hosted Supabase project; the owner applies it in the SQL Editor after review. It depends only on the foundation migration, not on the B2C enquiries migration (either order works; both are tested).

## What changed

| Area | Behaviour |
|---|---|
| Creation | `public.create_retailer_with_lead(...)` creates the retailer and its first lead (stage `new`) in one transaction. If the lead insert fails (for example an invalid source) the retailer is rolled back. SECURITY INVOKER, so row level security and every trigger apply to the caller; it also checks `can_write` for the organisation the server passes (taken from the session, never from the request body). |
| Retries | The service makes a fresh id per call and passes it as `p_id`. The same id again returns what exists and writes nothing; the same id with a different business, or an id that belongs to another organisation, is refused (23505, mapped to a 409). A retailer left without a lead by the old two-step write gets its lead when the same id is retried. |
| Source | `leads.source`, one of `manual, meta_ads, google_ads, referral, field_sales, website, other`. Existing leads stay `NULL` (nothing is guessed). A person creating a lead by hand (form or API, source omitted) gets `manual` unless they give another value. `manual` means the lead really was entered by hand; it is never a fallback for unknown attribution. **Write-once**: it can be set while empty and never changed or cleared after. Editing the retailer never touches it. |
| Stage | A database trigger enforces the matrix below for every role. A new lead must start at `new`. |
| Lost reason | `leads.lost_reason`, optional, 1 to 500 characters, only while the stage is `lost`. Reopening a lost lead clears it; the history keeps it. |
| History | `lead_stage_history` (append-only, written by trigger): lead, from, to, lost reason, who, when. It records changes from now on; earlier changes are not invented. Readable by organisation members; no application role can write, edit or delete it. |
| Score / temperature | The column checks stay (0 to 100; HOT, WARM, COLD). New: when both are set and either one is written, they must agree with `temperatureFor` (75 or more HOT, 55 or more WARM, otherwise COLD). NULL is always valid, and an old disagreeing row is left alone until its score or temperature is written. No scoring formula was added (B-2). |
| Owner | An owner must be a member of the lead's organisation. (There is still no assignment UI or API: that is B-3.) |
| Deletion | A lead cannot be deleted, and a retailer that has a lead cannot be deleted. Only deleting the whole organisation removes them (cascade). A retailer with no lead can still be deleted by an admin. No archive UI was added. |
| Indexes | `leads (org_id, retailer_id, last_activity_at desc)`, `leads (org_id, last_activity_at desc)`, `leads (org_id, owner_id)` (where set), `leads (org_id, source)` (where set), `lead_stage_history (org_id, lead_id, created_at desc)`. The existing `(org_id, stage)` is kept; `unique (org_id, id)` on leads supports the history foreign key. |

## Stage transition matrix

Open stages: new, qualified, contacted, interested, negotiation. The same stage again is always allowed.

| from \ to | new | qualified | contacted | interested | negotiation | won | lost |
|---|---|---|---|---|---|---|---|
| new | . | yes | yes | yes | yes | no | yes |
| qualified | yes | . | yes | yes | yes | no | yes |
| contacted | yes | yes | . | yes | yes | no | yes |
| interested | yes | yes | yes | . | yes | yes | yes |
| negotiation | yes | yes | yes | yes | . | yes | yes |
| won | no | no | no | no | yes | . | yes |
| lost | no | yes | yes | no | no | no | . |

Reasoning: the existing board lets people drag a card anywhere, so open stages move freely (a correction is normal). `won` needs real interest first. A won lead can be reopened to negotiation or marked lost. A lost lead can only be reopened to qualified or contacted, never straight to new or won, so it cannot silently disappear into the fresh-leads list. **These rules are a judgement call for the owner to confirm**; they change in one SQL function (`private.lead_transition_allowed`).

## Application changes

- `POST /api/retailers` accepts an optional `source`; an unknown value is a 400. `PATCH /api/leads/:id` (and `/api/pipeline/:id`) accepts an optional `lostReason`, used only with a move to `lost`. A move the database refuses is a **409** with its plain message (before, any stage was accepted).
- CSV import: retailers gain an optional `source` column (an explicit valid value is kept; **blank or missing stays NULL, never `manual`**; an unknown value rejects that row with a clear message). Duplicate detection is unchanged and does not look at the source.
- Until the migration is applied, creating a retailer falls back to the old two-step write and refuses any source other than `manual` or unknown (NULL). Remove the fallback once the migration is live.
- Not changed: the UI (the pipeline board shows its existing "Couldn't move the card" message on a refused move; a lost-reason prompt belongs to B-5), the sample demo, B2C, AI, Google Places.

## Decisions kept out of B-1

- No unique constraint on email, phone or Instagram (existing data is unaudited; shared details can be legitimate). CSV duplicate detection is unchanged. No manual-path duplicate warning was added.
- Nothing was merged or deleted.

## Verification

`tests/b2b-lead-integrity-db.test.ts` runs the real migration SQL in PGlite (with and without the B2C migration): atomic create and rollback, retries, all 49 stage pairs, lost reason and history, source, score/temperature bands against `temperatureFor` for 0 to 100, roles, cross-organisation writes, helper permissions, deletion protection, organisation cascade, migration independence, and the documented rollback followed by reapplication. PGlite is a single connection, so true parallel behaviour of the advisory lock was **not** exercised; a scratch real-PostgreSQL check can be run if wanted.
