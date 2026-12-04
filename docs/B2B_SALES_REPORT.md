# B2B Lead Agent: sales reporting and analytics (milestone B-6)

Status: built and tested locally. **One migration, not applied** (`supabase/migrations/20261118000000_b2b_sales_report.sql`). Live organisations only; the public sample demo has no report. Not committed.

Page: `/b2b/report` (linked from B2B Leads). API: `GET /api/b2b/report`. Every role that can read data can read it.

## Why a migration

The report needs counts grouped by stage, source, category, location and day, plus "time in current stage" from the stage history. The Supabase client cannot `GROUP BY`; without a database function the app would have to download every lead, task, activity and stage-history row and count them in the server, which gets slower with every lead. The migration adds **one read-only function** (`public.b2b_sales_report`) and nothing else: no table, column, index or copied data. Rollback: `drop function public.b2b_sales_report(uuid, timestamptz, timestamptz, integer, text);`.

It must be applied **after** the B-1, B-3 and B-4 migrations (it reads `leads.source`, `lead_stage_history`, `tasks.lead_id` / `trigger_key` and `lead_activities`). Until then the page and API say "not set up yet" (503); nothing else changes.

## Date window

`range` = last 30 / 90 / 365 days, all time, or custom `from`–`to` (calendar dates, UTC; **`to` is the last day included**, sent to the database as the following midnight because the database end is exclusive). The default is the last 90 days (today and the 89 days before). `from` is inclusive. A bad date is a 400 / on-page message and never reaches the database.

| Section | Uses the window? | What the window selects |
| --- | --- | --- |
| Pipeline overview | no | every lead, now |
| Lead source analysis | yes | leads **created** in the window (the cohort) |
| Conversion (won, lost, win rate, stage-to-stage) | yes | the same cohort |
| Outcomes recorded in the window | yes | stage-history rows to won / lost **dated** in the window |
| Ageing and follow-up workload | no | open leads and pending lead tasks, now |
| Sales activity and trend | yes | interactions whose **occurred_at** is in the window |
| Category and location | no | every lead, now |

## Metric definitions

- **Total / open / closed**: leads; open = stage not won or lost; closed = won + lost.
- **Temperature**: score ≥ 75 Hot, ≥ 55 Warm, otherwise Cold (the existing B-2 rule, read from the saved `temperature`). Temperature counts describe **open leads only**: a won or lost lead is in no temperature class (migration `20261122`; the earlier function counted closed HOT leads). A lead with **no saved score is "Not scored"** and is never counted as Cold. A saved score of 0 is a real score (Cold).
- **Source**: as stored. A NULL source is returned as NULL and shown as **"Unknown"**; it is never merged into manual.
- **Won / lost (conversion)**: cohort leads currently at won / lost.
- **Win rate** = won ÷ (won + lost) over the cohort. Open leads are excluded from the denominator (they have not had the chance to convert). Zero closed leads → "Not available", never 0% or 100%. Per-source win rates use the same formula and carry a "small sample" note under 5 closed leads.
- **Stage-to-stage** = leads that reached stage B ÷ leads that reached stage A, for consecutive open stages, from `lead_stage_history`. "Reached" = the lead's highest recorded stage on the won-path (`new < qualified < contacted < interested < negotiation < won`) is at or beyond that stage, so a lead that skipped a stage counts as having passed it; `lost` is an exit, not a step up. Leads with **no history are left out and counted separately** ("leads without history"); no transition is invented.
- **Outcomes in window**: distinct leads with a history row to won (or lost) dated in the window, regardless of when created. Differs from the cohort win rate by design (closed-date versus created-date); the page says so.
- **Time in current stage** (open leads): now − the latest history entry into the lead's current stage. Buckets 0–7, 8–14, 15–30, 31+ days. **No history → "Unknown"** (not 0). Average days per open stage is NULL when no open lead is in that stage.
- **Idle / stale**: idle = days since `last_activity_at` (the later of the last stage change and the last recorded interaction, B-4). **Stale** = open and `last_activity_at` older than 14 days — the same rule and threshold as the B-3 stale-lead list, so the counts agree.
- **No interaction logged**: open leads with no `lead_activities` row ever.
- **Pending follow-ups**: lead tasks (`lead_id` not null) with status open or postponed. Overdue = due DATE (UTC) before today's date (due today is not overdue; migration `20261122`, which replaced the earlier "due before now" rule); due next 7 days = today through today + 6 (UTC dates); no due date counted separately; kind from `trigger_key` (`stage:*`, `stale`, none = added by hand). Tasks not linked to a lead are not included.
- **Sales activity**: count of `lead_activities` by type, distinct leads touched, and a trend by day / week (Monday start) / month, UTC, by `occurred_at`. **These are manual records, not proof that anything was sent.**
- **Category / location**: grouped on the trimmed, lower-cased value, so case and spacing do not split a group; blank or missing becomes one "No category" / "No location" group (key NULL). The 20 largest groups are returned with the number of distinct groups; each has stage and temperature distribution.

## Data sources and query strategy

One RPC per page view. The function runs 8 aggregate statements over `leads` (joined to `retailers` for category and location), `lead_stage_history`, `tasks` and `lead_activities`, all filtered by `org_id`, and returns ~a few KB of JSON. No row is fetched by the app; the app issues no table reads for the report (a test asserts it). It uses the existing indexes (`leads (org_id, …)`, `lead_stage_history (org_id, lead_id, created_at)`, `lead_activities (org_id, occurred_at)`). Dimension groups are capped at 20.

Security: `SECURITY INVOKER`, so Row Level Security applies as for the tables; additionally it raises 42501 for a caller who is not a member of the organisation. `anon` cannot execute it. The organisation id always comes from the session, never from the request. The function writes nothing (a test asserts identical row counts before and after).

## Limitations

- Not applied to any hosted database; verified against the migration SQL in PGlite with known data.
- Stage-to-stage and "time in stage" depend on `lead_stage_history`, which exists from B-1; a lead whose history predates it shows as without history.
- A retailer with several leads contributes each lead; category and location come from the retailer.
- Only the top 20 categories and locations are listed; the rest are counted in "distinct".
- The activity trend is by when something happened, which can be backdated up to two years by the person recording it.
- No export, scheduled email or saved report; no per-assignee breakdown (no assignment exists).
