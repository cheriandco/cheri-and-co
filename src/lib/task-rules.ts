/** Shared definitions of "pending task", "open lead" and "hot lead", so the dashboard, the Orchestrator, the recommendations and the B2B numbers count the same things.
 *  Pure: no database, no network. */
import type { Retailer, Task } from "@/types";

/** A task that still needs doing: open or postponed. (The B2B sales report already counts both as pending; a postponed task is not finished.) */
export const PENDING_TASK_STATUSES = ["open", "postponed"] as const;
export const isPendingTask = (t: Pick<Task, "status">): boolean => (PENDING_TASK_STATUSES as readonly string[]).includes(t.status);

/** A lead that is still in play: not won and not lost. */
export const isOpenLead = (r: Pick<Retailer, "stage">): boolean => r.stage !== "won" && r.stage !== "lost";
/** A hot lead is one that is still in play. A won or lost retailer is not a lead to chase, whatever its saved temperature says. */
export const isHotLead = (r: Pick<Retailer, "stage" | "temperature">): boolean => r.temperature === "HOT" && isOpenLead(r);

/** The sentence recorded in a follow-up's history and the activity log when its status or due date changes. One wording for every place that changes a follow-up. */
export function followUpChangeText(change: { status?: "open" | "done" | "postponed"; dueDate?: string }): string {
  const what = change.status === "done" ? "Completed the follow-up" : change.status ? `Marked the follow-up ${change.status}` : "Updated the follow-up";
  return what + (change.dueDate ? ` (now due ${change.dueDate})` : "");
}
