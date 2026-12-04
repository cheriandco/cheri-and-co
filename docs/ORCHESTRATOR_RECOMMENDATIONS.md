# Orchestrator recommendations from actual data

Status: built and tested locally. **No migration, no new table, no new API route, no new permission, no AI.** Live organisations only; the public sample demo's Orchestrator keeps its sample recommendations. Nothing here sends a customer message, creates a record by itself, or calls an outside service. Not committed.

## Metrics versus recommendations

- **Metrics** are counts read from the organisation's own records: the agent headlines on the Orchestrator ("2 enquiries need a person (…)") and the dashboard card.
- **Recommendations** are deterministic rules applied to those counts. Each new live recommendation carries `evidence`, shown as **"Based on: …"**, which is the measured fact behind it (for example "2 enquiries with status New"). The existing hot-lead, negotiation and pending-approval rules show no "Based on" line.
- A signal that could not be read (migration not applied, read failed) is `null` and produces **no** recommendation. Nothing is guessed, scored or predicted.
- A recommendation never acts. A person opens it, or turns it into a task with "Create task" (needs `tasks:write`).

## Rules (`src/lib/orchestrator-recs.ts`, pure)

| Key | Agent | Fires when | Priority | Links to |
|---|---|---|---|---|
| `b2c-ready-to-buy` | B2C | enquiries **needing a person** whose customer wording says they are ready to buy (same reading as the "Ready to buy" badge) | high | the oldest such enquiry |
| `b2c-new` | B2C | enquiries with status New | high | `/b2c?status=new` |
| `b2c-draft-ready` | B2C | status Draft ready (a draft to review, or a rejected reply to rework) | medium | `/b2c?status=draft_ready` |
| `b2c-approved` | B2C | status Approved: a person sends it **outside the app** and records it | high | `/b2c?status=approved` |
| `b2c-overdue-followups` | B2C | open B2C follow-ups whose due date (UTC) is before today | high | `/tasks` |
| `b2b-handoff` | B2B | won leads awaiting a customer/order handoff (existing read-only summary) | medium | `/b2b` |
| `crm-overdue-tasks` | CRM | open tasks past their due date, **excluding** B2C enquiry follow-ups | high | `/tasks` |

Existing rules are unchanged and still run on the organisation's live records: hot leads not yet won or lost, deals in negotiation, and "Clear N pending approvals". Amazon is not connected for live organisations and produces no recommendation.

**No duplicates.**
- Replies *awaiting approval* get no B2C recommendation of their own: the cross-agent "Clear N pending approvals" already covers them.
- Overdue B2C follow-ups are counted once (the B2C rule); the general overdue-tasks count excludes tasks whose source is "B2C enquiry".
- One list: no repeated key, and a suggestion whose title matches an **open task** is hidden (the existing rule). The titles contain counts, so when a count changes the title changes and the suggestion can reappear.
- Ordered high, medium, low (stable inside a priority) and capped at 6 (it was 5).

## Where it appears and how "Create task" stays consistent

`getOrchestratorBrief` and `getSuggestions` (the CRM page and `/api/crm/suggestions`) both build the list in one function, so "Create task" always finds what the Orchestrator showed (the key is looked up on the server; the browser only names it). A task made from a B2C recommendation has source "B2C Sales Agent". It is **not** a "B2C enquiry" follow-up, so the one-open-follow-up rule is not touched.

## Data read (all read-only, organisation-scoped, one read per request)

| Signal | Source |
|---|---|
| enquiry counts, oldest waiting, overdue follow-ups | existing `getB2cEnquirySummary` (enquiries, open B2C tasks) |
| ready to buy | inbound message text of up to 100 enquiries that need a person (oldest first), one batched read, evaluated with the existing `readEnquiry`; nothing stored |
| overdue general tasks | new `src/services/task-signals.ts`: open tasks with a due date, this organisation, up to 500 |
| won leads awaiting handoff | existing read-only `b2b_handoff_summary` |

## Files

Created: `src/lib/orchestrator-recs.ts`, `src/services/task-signals.ts`, `tests/orchestrator-recs.test.ts` (25 tests), this document.
Modified: `src/lib/agent-logic.ts` (optional `Suggestion.evidence`), `src/lib/b2c-summary.ts` (`readyToBuy`), `src/services/b2c-summary.ts`, `src/services/b2c-view.ts` (one word: `readyToBuy` is exported), `src/services/index.ts` (live brief and suggestions), `src/components/agent-views.tsx` ("Based on" line and a one-sentence note).

## Tests and what they prove

`tests/orchestrator-recs.test.ts`: each rule with its wording and evidence; replies awaiting approval, replied and closed produce nothing; the overdue boundary (due today is not overdue); ready-to-buy ordering, and that a ready customer whose reply is with an approver is not counted; "not read means no recommendation"; the merge rules (duplicates, open-task titles, order, cap); the live brief reading real rows; the suggestion list matching the brief; organisation isolation (another organisation's enquiries and tasks never count, and every read filters by organisation); missing data (migration absent, message table unreadable); the demo untouched; no write and no database function other than the read-only handoff summary; rendering; a source guard (no AI, network, messaging or write call in the new modules); and route permissions (viewers can read but get 403 on "Create task", staff can, an unknown key is 404, a cross-site request is 403).

Mutation checks: dropping the organisation filter on the task signal, dropping the B2C exclusion, removing the open-task dedupe, and counting replies already with an approver each make the tests fail.

These use a recording fake client: they prove application logic, **not RLS or the hosted database**. Not viewed in a browser.

## Known limitations

- Not verified against a hosted database or in a browser (no approved development database).
- Stale-lead detection is not a recommendation (it has its own page and API); the hot-lead rule's wording is unchanged.
- No assignee or owner is recommended: the app cannot assign tasks to people yet.
- "Ready to buy" is the closed-vocabulary reading of the customer's words; it can miss or misread unusual phrasing, and at most 100 enquiries are read for it.
- A failed read of the task list fails the whole brief (existing behaviour of the store read, unchanged).

## Update: shared definitions (cross-agent audit)

Pending now means open **or postponed**, overdue uses the one shared rule (due date in UTC before today), and "hot lead" excludes won and lost retailers. See `docs/CROSS_AGENT_AUDIT.md` and `docs/LIVE_OVERVIEW.md`.
