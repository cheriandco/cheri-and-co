/** One operational signal for the Orchestrator: how many pending (open or postponed) tasks are past their due date. Live organisations only, read only, never throws.
 *  B2C enquiry follow-ups are left out on purpose: they are counted once, in the B2C recommendation. */
import { cache } from "react";
import { isLiveOrg } from "@/lib/auth/access";
import { isOverdue } from "@/lib/overdue";
import { PENDING_TASK_STATUSES } from "@/lib/task-rules";
import { ctx } from "./live";

const LIMIT = 500;

async function overdueOnce(): Promise<number | null> {
  if (!(await isLiveOrg())) return null;
  try {
    const { supabase, orgId } = await ctx();
    const { data, error } = await supabase.from("tasks").select("due_at, source").eq("org_id", orgId).in("status", [...PENDING_TASK_STATUSES]).not("due_at", "is", null).limit(LIMIT);
    if (error) return null;
    const now = new Date();
    return ((data ?? []) as { due_at: string | null; source: string | null }[]).filter((t) => t.source !== "B2C enquiry" && isOverdue(t.due_at, now)).length;
  } catch {
    return null;
  }
}
/** The brief and the suggestion list both ask in one request; `cache` makes that one read. */
export const getOverdueTaskCount: () => Promise<number | null> = cache(overdueOnce);
