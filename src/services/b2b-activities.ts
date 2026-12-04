/** B2B sales activity history (milestone B-4), live organisations only. Rows of public.lead_activities from the B2B lead activities migration, which is not
 *  applied until the owner applies it: until then reading or recording throws ActivitiesNotSetUpError (the API answers 503), while the helpers other code relies on
 *  (lastActivityByLead, recentActivityCount) quietly report "no data" so stale-lead detection and the orchestrator keep working.
 *
 *  A human activity is a record, never a message: nothing is sent. The database sets the creator and raises the lead's last_activity_at; stage changes stay in
 *  lead_stage_history and are only ever merged into a timeline for display, never stored as activities. */
import { ACTIVITY_LABELS, isActivityType, type ActivityInput, type ActivityType } from "@/lib/b2b-activities";
import { ConflictError } from "@/lib/auth/access";
import { ctx, fail, liveLog } from "./live";
import { loadLead } from "./b2b-followups";
import { asStage } from "./live-map";

/** The activity table does not exist yet (the migration has not been applied). The API answers 503. */
export class ActivitiesNotSetUpError extends Error {
  constructor() { super("Sales activity history is not set up yet. The database migration for it has not been applied."); this.name = "ActivitiesNotSetUpError"; }
}
type DbError = { code?: string; message: string };
const notSetUp = (e: DbError) => e.code === "42P01" || e.code === "PGRST205" || e.code === "PGRST200" || /lead_activities|schema cache/i.test(e.message);
function check(error: DbError | null): void {
  if (!error) return;
  if (notSetUp(error)) throw new ActivitiesNotSetUpError();
  if (error.code === "P0001") throw new ConflictError(error.message);
  fail(error);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLS = "id, lead_id, retailer_id, type, description, occurred_at, created_by, created_at";
interface ActivityRow { id: string; lead_id: string; retailer_id: string; type: string; description: string; occurred_at: string; created_by: string | null; created_at: string }

export interface LeadActivity {
  kind: "activity"; id: string; leadId: string; retailerId: string; type: ActivityType; label: string; description: string;
  /** When it happened. */ occurredAt: string; /** When it was recorded (set by the database). */ recordedAt: string; /** The organisation member who recorded it; null if that account was deleted. */ createdBy: string | null;
}
export interface StageChange { kind: "stage_change"; id: string; leadId: string; fromStage: string | null; toStage: string; lostReason: string | null; occurredAt: string; createdBy: string | null }
export type TimelineEntry = LeadActivity | StageChange;

export function toActivity(r: ActivityRow): LeadActivity {
  const type: ActivityType = isActivityType(r.type) ? r.type : "note";
  return { kind: "activity", id: r.id, leadId: r.lead_id, retailerId: r.retailer_id, type, label: ACTIVITY_LABELS[type], description: r.description, occurredAt: r.occurred_at, recordedAt: r.created_at, createdBy: r.created_by };
}
/** Newest first; the id breaks ties so the order is stable. */
const newestFirst = (a: TimelineEntry, b: TimelineEntry) => (a.occurredAt === b.occurredAt ? (a.id < b.id ? 1 : -1) : a.occurredAt < b.occurredAt ? 1 : -1);

export const DEFAULT_LIMIT = 100, MAX_LIMIT = 500;

async function stageChanges(supabase: Awaited<ReturnType<typeof ctx>>["supabase"], orgId: string, leadId: string, limit: number): Promise<StageChange[]> {
  const { data, error } = await supabase.from("lead_stage_history").select("id, lead_id, from_stage, to_stage, lost_reason, actor_id, created_at").eq("org_id", orgId).eq("lead_id", leadId)
    .order("created_at", { ascending: false }).order("id").limit(limit);
  if (error) { if (notSetUp(error) || error.code === "42P01") return []; fail(error); }
  return ((data ?? []) as { id: string; lead_id: string; from_stage: string | null; to_stage: string; lost_reason: string | null; actor_id: string | null; created_at: string }[])
    .map((r) => ({ kind: "stage_change" as const, id: r.id, leadId: r.lead_id, fromStage: r.from_stage, toStage: asStage(r.to_stage), lostReason: r.lost_reason, occurredAt: r.created_at, createdBy: r.actor_id }));
}

/** A lead's history, newest first. Human activities only, or (includeStages) merged with its stage changes, each entry marked by `kind`. null when the lead is not in
 *  this organisation. */
export async function liveLeadActivities(leadId: string, opts: { includeStages?: boolean; limit?: number } = {}): Promise<TimelineEntry[] | null> {
  const { supabase, orgId } = await ctx();
  if (!(await loadLead(supabase, orgId, leadId))) return null;
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
  const { data, error } = await supabase.from("lead_activities").select(COLS).eq("org_id", orgId).eq("lead_id", leadId)
    .order("occurred_at", { ascending: false }).order("id", { ascending: false }).limit(limit);
  check(error);
  const out: TimelineEntry[] = ((data ?? []) as ActivityRow[]).map(toActivity);
  if (opts.includeStages) out.push(...(await stageChanges(supabase, orgId, leadId, limit)));
  return out.sort(newestFirst).slice(0, limit);
}

/** Every human activity on a retailer's leads, newest first. null when the retailer is not in this organisation. */
export async function liveRetailerActivities(retailerId: string, opts: { limit?: number } = {}): Promise<LeadActivity[] | null> {
  if (!UUID.test(retailerId)) return null;
  const { supabase, orgId } = await ctx();
  const r = await supabase.from("retailers").select("id").eq("org_id", orgId).eq("id", retailerId).maybeSingle();
  if (r.error) fail(r.error);
  if (!r.data) return null;
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
  const { data, error } = await supabase.from("lead_activities").select(COLS).eq("org_id", orgId).eq("retailer_id", retailerId)
    .order("occurred_at", { ascending: false }).order("id", { ascending: false }).limit(limit);
  check(error);
  return ((data ?? []) as ActivityRow[]).map(toActivity);
}

export interface RecordedActivity { activity: LeadActivity; lastActivityAt: string }

/** Records a human activity on a lead. The creator and the lead's last_activity_at are set by the database. null when the lead is not in this organisation. */
export async function liveRecordActivity(leadId: string, input: ActivityInput): Promise<RecordedActivity | null> {
  const { supabase, orgId } = await ctx();
  const lead = await loadLead(supabase, orgId, leadId);
  if (!lead) return null;
  const row: Record<string, unknown> = { org_id: orgId, lead_id: leadId, retailer_id: lead.retailerId, type: input.type, description: input.description };
  if (input.occurredAt) row.occurred_at = input.occurredAt;
  const { data, error } = await supabase.from("lead_activities").insert(row).select(COLS).single();
  check(error);
  const after = await loadLead(supabase, orgId, leadId);
  await liveLog({ agent: "b2b", action: `Recorded ${ACTIVITY_LABELS[input.type].toLowerCase()} for ${lead.business}` });
  return { activity: toActivity(data as ActivityRow), lastActivityAt: after?.lastActivityAt ?? lead.lastActivityAt };
}

/* ---------- helpers for other services ---------- */

/** The latest human activity of each given lead. Leads with none are absent (so "no data" is never turned into a date). Before the migration is applied this
 *  returns an empty map instead of failing, so callers fall back to the lead's own last_activity_at. */
export async function lastActivityByLead(leadIds: string[]): Promise<Map<string, { at: string; type: ActivityType }>> {
  const out = new Map<string, { at: string; type: ActivityType }>();
  if (!leadIds.length) return out;
  const { supabase, orgId } = await ctx();
  for (let i = 0; i < leadIds.length; i += 100) {
    const { data, error } = await supabase.from("lead_activities").select("lead_id, type, occurred_at").eq("org_id", orgId).in("lead_id", leadIds.slice(i, i + 100))
      .order("occurred_at", { ascending: false }).limit(1000);
    if (error) { if (notSetUp(error)) return new Map(); fail(error); }
    for (const r of (data ?? []) as { lead_id: string; type: string; occurred_at: string }[]) {
      const cur = out.get(r.lead_id);
      if (!cur || r.occurred_at > cur.at) out.set(r.lead_id, { at: r.occurred_at, type: isActivityType(r.type) ? r.type : "note" });
    }
  }
  return out;
}

/** How many human activities were recorded in the last `days` days (capped at 1000), or null when that cannot be known (not set up, or a read fault). */
export async function recentActivityCount(days = 7, now = new Date()): Promise<number | null> {
  try {
    const { supabase, orgId } = await ctx();
    const since = new Date(now.getTime() - days * 86_400_000).toISOString();
    const { data, error } = await supabase.from("lead_activities").select("id").eq("org_id", orgId).gte("occurred_at", since).limit(1000);
    if (error) return null;
    return ((data ?? []) as unknown[]).length;
  } catch { return null; }
}
