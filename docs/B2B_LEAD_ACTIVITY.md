# B2B Lead Agent: sales activity and interaction history (milestone B-4)

Status: built and tested locally. **Needs one migration, not applied**: `supabase/migrations/20261117000000_b2b_lead_activities.sql` (after the B-1 migration; independent of B-3). Until it is applied the activity API answers `503 not set up yet`, stale-lead detection works from `leads.last_activity_at` exactly as in B-3, and the orchestrator omits the interaction count. Not committed.

## What it is

A record of what a **person** did or heard on a lead. It is not a messaging feature: a WhatsApp or email entry is a note that a conversation happened; nothing is sent. It is not a second CRM: it is one table tied to the existing `leads` and `retailers`. No assignment, no AI.

## Data model: `public.lead_activities`

| Column | Notes |
|---|---|
| `id` | uuid |
| `org_id` | the organisation (from the session, never the request) |
| `lead_id`, `retailer_id` | composite FKs `(org_id, lead_id)` and `(org_id, retailer_id)`; a trigger makes `retailer_id` the lead's own retailer and refuses a different one |
| `type` | `call`, `whatsapp`, `email`, `meeting`, `note`, `follow_up_outcome` |
| `description` | human-written, 1 to 2000 characters (blank refused) |
| `occurred_at` | when it happened. Default now; may be earlier (up to 2 years back), never in the future (5 minutes' drift allowed) |
| `created_by` | the signed-in organisation member, set by the database (a different value is refused). Cleared to NULL only if that user account is deleted; the record stays |
| `created_at` | when it was recorded; set by the database, never by the client |

**Append-only.** API roles have no update or delete privilege; a trigger refuses any edit or delete even from a privileged connection (except clearing a deleted user's id, and removing a whole organisation). A mistake is corrected by adding a note. **RLS**: read = member, insert = owner/admin/approver/staff (`can_write`). Indexes: per lead, per retailer, per organisation by time.

**Stage changes are separate.** B-1's `lead_stage_history` is untouched: recording an activity adds no history row and a stage change adds no activity (tested). Both can be shown together on request, each entry marked `kind: "activity"` or `kind: "stage_change"`.

## `last_activity_at`

After an insert the database raises the lead's `last_activity_at` to the activity's `occurred_at` when that is later. It is never lowered (a back-dated entry cannot make a lead look less active), and only that column is written: stage, score, owner and source are untouched. A stage change still sets it to the time of the move (B-1/B-3 behaviour unchanged). All six types count as genuine human activity because every one is typed by a person; automatic events (stage-change tasks, scoring) never write it.

## API

| Route | Permission | Notes |
|---|---|---|
| `GET /api/b2b/leads/:id/activities` | `data:read` | `{ activities }` newest first; `?limit=` (max 500, default 100); `?includeStages=true` merges stage changes |
| `POST /api/b2b/leads/:id/activities` | `pipeline:write` | `{ type, description, occurredAt? }`, returns 201 `{ activity, lastActivityAt }` |
| `GET /api/b2b/retailers/:id/activities` | `data:read` | all activity on the retailer's leads |

404 for another organisation's lead or retailer (indistinguishable from missing) and for non-live organisations; 400 for invalid input; 409 if the database refuses (for example a retailer that is not the lead's); 503 before the migration. There are deliberately no PATCH, PUT or DELETE routes.

For other services: `getLeadActivities` and `recordLeadActivity` in `src/services/index.ts` (the CRM service layer), and the orchestrator's B2B headline now reads "N interactions logged this week" (left out when the count cannot be read).

## Stale-lead logic (changes to B-3)

B-3: stale = open lead with no stage change for 14 days (the only activity then recorded). B-4: stale = open lead with **no recorded activity for 14 days**, counted from the lead's `last_activity_at`, which is the later of its last stage change and its last logged interaction. The threshold is **unchanged (14 days)**, so the only effect is that a lead someone has actually worked (a call, meeting, note) stops being reported as stale: that is the impact, and it is tested (13 days not stale, 14 is; a recent interaction removes a lead from the list).

- Each stale lead now reports `lastHumanActivityAt`, `lastHumanActivityType` and `basis`: `human_activity` when the idle days are counted from a logged interaction, `stage_change` when from a stage change (or when nothing was ever logged).
- **Older leads and missing data**: a lead with no logged activity keeps its own `last_activity_at`; no activity timestamp is ever invented or backfilled. Before the migration the behaviour is B-3's.
- Rationale for not counting only human activity: a stage move is itself a recorded touch, and the stage follow-up task already prompts the next step; ignoring it would flag a lead moved to "negotiation" yesterday as neglected. If the owner prefers a stricter "human interactions only" rule, it is a small change (it needs a per-lead aggregate rather than the single date).
- Duplicate stale tasks: unchanged and tested. One pending `stale` task per lead (database rule); none created if one was made in the last 14 days (open or done); a second run creates nothing; recording an interaction later does not create or duplicate one. An existing pending stale task is not auto-closed when an activity arrives; a person completes it.
- The task text now reads "no activity for N days" (was "no stage change").

## Limitations

- No UI (B-5). No editing or deletion by design.
- An activity cannot be attached to a customer or an order, only to a lead (and through it the retailer).
- Creator is shown as an id; resolving names is a UI concern.
- Stale tasks are still created only when someone runs the action; no scheduler.
- The real-PostgreSQL concurrency check done for B-1 was not repeated; the rules are enforced in PGlite.
