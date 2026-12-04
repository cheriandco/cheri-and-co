/** The one definition of "overdue" used on the dashboard, in the Orchestrator, in the B2C counts, in the B2B follow-up text and as the badge on the Tasks page.
 *  Pure: no database, no network.
 *
 *  A pending task is overdue when its due DATE (UTC) is before today's date (UTC). Due today is not overdue, and a task with no due date is never overdue.
 *  Dates, not instants, because tasks are created with different times of day (17:00 local for CRM and B2B, 12:00 UTC for B2C): comparing instants would make the same
 *  task overdue in one place and not in another. (The B2B sales report is computed inside the database and compares instants; see docs/CROSS_AGENT_AUDIT.md.) */

const dayOf = (iso: string): string => iso.slice(0, 10);

export function isOverdue(dueAt: string | null | undefined, now: Date = new Date()): boolean {
  if (!dueAt) return false;
  const due = new Date(dueAt);
  if (Number.isNaN(due.getTime())) return false;
  return due.toISOString().slice(0, 10) < dayOf(now.toISOString());
}

/** Whole calendar days (UTC) from today to the due date: negative when overdue, 0 when due today. null when there is no (valid) due date. */
export function daysUntilDue(dueAt: string | null | undefined, now: Date = new Date()): number | null {
  if (!dueAt) return null;
  const due = new Date(dueAt);
  if (Number.isNaN(due.getTime())) return null;
  const a = Date.parse(`${due.toISOString().slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${dayOf(now.toISOString())}T00:00:00Z`);
  return Math.round((a - b) / 86_400_000);
}
