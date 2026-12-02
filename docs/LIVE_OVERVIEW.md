# Live dashboard KPI row and Reports sections

For live organisations only. The demo organisation and the public demo keep their sample dashboard and reports unchanged.

All figures are counts of the organisation's own records, read through the user's own Supabase session (so Row Level Security and organisation scoping apply). There is no AI, no trend, no percentage change and no chart: the app does not keep history, so none is invented.

## KPI row (`src/lib/live-overview.ts`, `src/components/live-kpi-row.tsx`)

| Card | Value | Second line |
|---|---|---|
| Pending approvals | approvals with status pending | "Waiting for a person to decide" |
| Pending tasks | open + postponed tasks | "N overdue" or "None overdue" |
| Enquiries needing a person | B2C new + draft ready + approved | replies awaiting approval, or why there is no number |
| Hot leads | HOT retailers not won or lost | retailers tracked |
| Won leads awaiting handoff | from the B2B handoff summary | who does the linking |
| Customers | customer count | "Across all three agents" |

A figure that could not be read (not set up, or a failed read) is `null`, shown as "–" with the reason. It is never shown as 0.

## Reports

- **B2C**: enquiries logged, need a person, awaiting approval, replied (a person's own record; the app sends nothing), ready to buy and still waiting, follow-ups overdue. "At least N" when the count stops at the first 500 enquiries. Distinct states for unavailable, not set up and empty.
- **Operations**: pending tasks, overdue tasks, pending approvals, customers, won leads awaiting handoff, hot leads.
- The Reports page hides the chart and table for a section with no series and shows "Nothing to show yet." only when a section has neither series nor metrics.

## Shared definitions

- Pending task: open or postponed (`src/lib/task-rules.ts`).
- Overdue: due date (UTC) before today's UTC date (`src/lib/overdue.ts`).
- Hot lead: HOT and not won or lost.

## Known limits

- The B2B sales report is computed in SQL and compares instants; see `docs/CROSS_AGENT_AUDIT.md` (F-1).
- Not browser-verified; fake-client tests do not prove Row Level Security.
