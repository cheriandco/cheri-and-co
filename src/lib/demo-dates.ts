/** Sample due dates that stay current. Demo tasks are defined as "N days from today" so they never go stale, and carry a real `dueAt`
 *  so the overdue badge and the Reports figure read the same date the Tasks page shows. Pure: the caller passes the clock. */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const utcDay = (now: Date, offsetDays: number): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays));

/** `time` is a label such as "4:00 PM"; `hourUtc` is the matching hour stored in `dueAt` (12 when unsure). */
export function demoDue(now: Date, offsetDays: number, time?: { label: string; hourUtc: number }): { due: string; dueAt: string } {
  const day = utcDay(now, offsetDays);
  const at = new Date(day.getTime() + (time?.hourUtc ?? 12) * 3_600_000);
  const date = `${String(day.getUTCDate()).padStart(2, "0")} ${MONTHS[day.getUTCMonth()]}`;
  const base = offsetDays === 0 ? "Today" : offsetDays === 1 ? "Tomorrow" : offsetDays === -1 ? "Yesterday" : date;
  return { due: time ? `${base}, ${time.label}` : base, dueAt: at.toISOString() };
}
