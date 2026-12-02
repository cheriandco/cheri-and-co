/** Read-only helpers for the B2B lead screens (milestone B-5). Each one is tolerant of the B-1 / B-3 migrations not being applied yet: when a column or table is
 *  missing it reports "unknown" instead of failing the page, so the screens never show a fabricated value and never break on an organisation that is behind. */
import { ctx } from "./live";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PendingFollowUp { count: number; /** The earliest due date among the pending tasks (ISO), or null when none has one. */ nextDue: string | null }

/** Pending (open or postponed) follow-up tasks per lead. An empty map when there are none or when the follow-up migration is not applied. */
export async function pendingFollowUps(): Promise<Map<string, PendingFollowUp>> {
  const out = new Map<string, PendingFollowUp>();
  try {
    const { supabase, orgId } = await ctx();
    const { data, error } = await supabase.from("tasks").select("lead_id, due_at").eq("org_id", orgId).in("status", ["open", "postponed"]).not("lead_id", "is", null).limit(5000);
    if (error) return out;
    for (const r of (data ?? []) as { lead_id: string | null; due_at: string | null }[]) {
      if (!r.lead_id) continue;
      const cur = out.get(r.lead_id) ?? { count: 0, nextDue: null };
      cur.count++;
      if (r.due_at && (!cur.nextDue || r.due_at < cur.nextDue)) cur.nextDue = r.due_at;
      out.set(r.lead_id, cur);
    }
  } catch { /* a read fault here only hides the follow-up indicator */ }
  return out;
}

/** Where a lead came from: the stored source (possibly null for a lead whose origin was never recorded), or undefined when it cannot be known (B-1 migration not applied). */
export async function leadSource(leadId: string): Promise<string | null | undefined> {
  if (!UUID.test(leadId)) return undefined;
  try {
    const { supabase, orgId } = await ctx();
    const { data, error } = await supabase.from("leads").select("source").eq("org_id", orgId).eq("id", leadId).maybeSingle();
    if (error || !data) return undefined;
    return (data as { source: string | null }).source;
  } catch { return undefined; }
}
