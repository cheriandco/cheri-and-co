# B2B Lead Agent: follow-up task management (milestone B-3)

Status: built and tested locally. **Needs one migration, not applied**: `supabase/migrations/20261116000000_b2b_lead_tasks.sql` (apply after the B-1 migration `20261115...`). Until it is applied the lead follow-up API answers `503 not set up yet`, the stage-change hook does nothing, and every existing task feature works exactly as before. Not committed.

## Scope

Lead assignment is **out of scope** (the organisation has one member). No assignment API, UI or rule was added; `leads.owner_id` and `tasks.assignee_id` are untouched and no task is given an assignee. No reminders, emails or messages are sent: a task is a to-do for a person. No AI. B-1 stage transitions and B-2 scoring are unchanged.

## Not a new task system

Follow-ups are ordinary rows of the existing shared `public.tasks` table, so they appear in the existing task list and can be completed there. The migration adds three optional columns:

| Column | Meaning |
|---|---|
| `lead_id` | The B2B lead the task is about. NULL for every general and B2C task (nothing rewritten). Composite FK `(org_id, lead_id)` to `leads(org_id, id)`, so a task can only point at a lead of its own organisation. |
| `trigger_key` | Why the system made it: `stage:<stage>` or `stale`. NULL for tasks a person typed in. Requires a `lead_id`. |
| `description` | What to do and why, 1 to 1000 characters. |

Also: a partial UNIQUE index (one **pending** task per lead and trigger: `open` and `postponed` both block, `done` frees the slot, tasks with no trigger are never limited); a guard trigger making `lead_id` and `trigger_key` immutable; and one lookup index. Row Level Security is unchanged (read = member, write = owner/admin/approver/staff, delete = owner/admin), which already covers the new columns. The rollback is in the migration header and keeps every task.

Because the index is in the database, duplicate prevention also holds when two requests race. A lead cannot be deleted (B-1), so its tasks stay with it; deleting a whole organisation still removes everything.

## What creates tasks

1. **A person** (`POST /api/b2b/leads/:id/tasks`): title, optional due date, priority, description. No trigger, so any number may exist.
2. **A stage change** (`moveDeal`): after a successful move INTO a different stage, one follow-up is created for that stage. The text reuses the existing per-stage suggestion; the due date is 1 day (new), 2 (qualified, interested, negotiation), 3 (contacted) or 7 (won) ahead at 17:00; priority is high/medium/low for HOT/WARM/COLD (medium when unscored). Lost creates none. If one for that lead and stage is still pending, nothing is created. A failure here never fails the move that was already saved.
3. **Stale leads** (`POST /api/b2b/stale`, run by a person): see below.

## Stale leads

> Updated in B-4 (see `docs/B2B_LEAD_ACTIVITY.md`): stale now means no recorded activity (a logged interaction or a stage change) for 14 days. The text below describes the B-3 rule, which is what applies when the activity migration is not applied.

A lead is stale when it is open (not won or lost) and **no stage change has been recorded for 14 days**. This is what the data supports: a live lead's last-activity date moves only when the stage changes (no calls, emails or notes are recorded until B-4), so "stale" is worded as "no stage change", never "no contact". `GET /api/b2b/stale` lists them oldest first with the days idle and whether a recent stale task exists (read only). `POST` creates one `stale` task per stale lead that has none created in the last 14 days (open or done, so a finished task is not recreated the next day), due today. At most 50 per run; the rest are reported as `deferred`. Running it twice creates nothing the second time. Nothing schedules it.

## API

| Route | Permission | Notes |
|---|---|---|
| `GET /api/b2b/leads/:id/tasks` | `data:read` | `{ tasks }`, newest first |
| `POST /api/b2b/leads/:id/tasks` | `tasks:write` | `{ title, due?, priority?, description? }` returns 201 `{ task }` |
| `PATCH /api/b2b/leads/:id/tasks/:taskId` | `tasks:write` | any of `title, due, priority, description, status`; lead and trigger are never writable |
| `GET /api/b2b/stale` | `data:read` | `{ staleDays, total, shown, leads }` |
| `POST /api/b2b/stale` | `tasks:write` | `{ staleDays, stale, created, alreadyHaveTask, deferred, tasks }` |

404 for another organisation's lead or task (indistinguishable from a missing one) and for non-live organisations; 400 for invalid input; 409 when reopening a task would duplicate a pending one; 503 before the migration. Every query is scoped by the session's organisation. The existing `PATCH /api/tasks/:id` also completes these tasks, and maps the same duplicate case to 409.

## Limitations

- "Stale" means no stage change for 14 days; real activity tracking is B-4.
- Stage tasks are not closed automatically when the lead moves on; a person completes them.
- Stale tasks are created when someone runs the action; there is no scheduler.
- No UI for lead tasks (B-5); the API is complete.
- The migration requires B-1 first.
