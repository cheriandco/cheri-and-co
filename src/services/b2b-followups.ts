/** B2B follow-up tasks (milestone B-3), live organisations only. These are ordinary rows of the existing shared `tasks` table, tied to a lead through three
 *  optional columns (lead_id, trigger_key, description) from the B2B lead tasks migration, which is not applied until the owner applies it: until then every
 *  function here throws FollowUpsNotSetUpError (the API answers 503) and the stage-change hook does nothing. The general task list and task API do not name the
 *  new columns, so they are unaffected either way.
 *
 *  A task is a to-do for a person. Nothing here sends a message, assigns anyone (the table's assignee is left alone) or changes a lead's stage or score. */
import { ConflictError } from "@/lib/auth/access";
import { AGENT_NAMES } from "@/lib/agents";
import {
  MAX_STALE_PER_RUN, STALE_DAYS, STALE_TRIGGER, daysIdle, staleFollowUp, stageFollowUp, type FollowUpPlan, type LeadFacts, type LeadTaskPatch,
} from "@/lib/b2b-followups";
import type { PipelineStage, Priority } from "@/types";
import { ctx, fail, liveLog } from "./live";
import { lastActivityByLead } from "./b2b-activities";
import type { ActivityType } from "@/lib/b2b-activities";
import { asStage, dueLabel, parseDue } from "./live-map";

/** The lead follow-up columns do not exist yet (the migration has not been applied). The API answers 503. */
export class FollowUpsNotSetUpError extends Error {
  constructor() { super("Lead follow-up tasks are not set up yet. The database migration for them has not been applied."); this.name = "FollowUpsNotSetUpError"; }
}

type DbError = { code?: string; message: string };
const notSetUp = (e: DbError) => e.code === "42703" || e.code === "PGRST204" || /lead_id|trigger_key|schema cache/i.test(e.message);
function check(error: DbError | null): void { if (error) { if (notSetUp(error)) throw new FollowUpsNotSetUpError(); fail(error); } }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEAD_TASK_LIMIT = 500;
const COLS = "id, title, source, due_at, priority, status, related_ref, lead_id, trigger_key, description, created_at";

interface TaskDbRow { id: string; title: string; source: string; due_at: string | null; priority: string; status: string; related_ref: string | null; lead_id: string | null; trigger_key: string | null; description: string | null; created_at: string }

export interface LeadTask {
  id: string; leadId: string; title: string; description: string | null; status: "open" | "done" | "postponed"; priority: Priority;
  due: string; dueAt: string | null; /** Why the system made it ("stage:contacted", "stale"); null for a task a person typed in. */ trigger: string | null; source: string; createdAt: string;
}

const asPriority = (v: string): Priority => (v === "high" || v === "low" ? v : "medium");
export function toLeadTask(r: TaskDbRow, now = new Date()): LeadTask {
  return {
    id: r.id, leadId: r.lead_id ?? "", title: r.title, description: r.description, status: r.status === "done" || r.status === "postponed" ? r.status : "open",
    priority: asPriority(r.priority), due: dueLabel(r.due_at, now), dueAt: r.due_at, trigger: r.trigger_key, source: r.source, createdAt: r.created_at,
  };
}

export type Supabase = Awaited<ReturnType<typeof ctx>>["supabase"];
export interface LeadView { leadId: string; retailerId: string; stage: PipelineStage; temperature: string | null; lastActivityAt: string; business: string; contact: string | null }

/** One lead of this organisation with its retailer's name and contact, or null when it is not here (another organisation's lead looks the same as a missing one). */
export async function loadLead(supabase: Supabase, orgId: string, leadId: string): Promise<LeadView | null> {
  if (!UUID.test(leadId)) return null;
  const l = await supabase.from("leads").select("id, retailer_id, stage, temperature, last_activity_at").eq("org_id", orgId).eq("id", leadId).maybeSingle();
  if (l.error) fail(l.error);
  const lead = l.data as { id: string; retailer_id: string; stage: string; temperature: string | null; last_activity_at: string } | null;
  if (!lead) return null;
  const r = await supabase.from("retailers").select("business, contact").eq("org_id", orgId).eq("id", lead.retailer_id).maybeSingle();
  if (r.error) fail(r.error);
  const rt = r.data as { business: string; contact: string | null } | null;
  if (!rt) return null;
  return { leadId: lead.id, retailerId: lead.retailer_id, stage: asStage(lead.stage), temperature: lead.temperature, lastActivityAt: lead.last_activity_at, business: rt.business, contact: rt.contact };
}
const factsOf = (v: LeadView): LeadFacts => ({ business: v.business, contact: v.contact, stage: v.stage, temperature: v.temperature });

/** Inserts one task for a lead. A second pending task for the same lead and trigger is refused by the database (unique index), which is reported as created: false. */
async function insertTask(supabase: Supabase, orgId: string, v: LeadView, plan: Omit<FollowUpPlan, "trigger"> & { trigger: string | null }, source: string): Promise<{ created: boolean; task?: LeadTask }> {
  const { data, error } = await supabase.from("tasks").insert({
    org_id: orgId, title: plan.title, source, due_at: plan.dueAt, priority: plan.priority, related_ref: `/retailers/${v.retailerId}`,
    lead_id: v.leadId, trigger_key: plan.trigger, description: plan.description,
  }).select(COLS).single();
  if (error?.code === "23505") return { created: false };
  check(error);
  return { created: true, task: toLeadTask(data as TaskDbRow) };
}

/* ---------- tasks of one lead ---------- */

/** The tasks linked to a lead, newest first. null when the lead is not in this organisation. */
export async function liveLeadTasks(leadId: string): Promise<LeadTask[] | null> {
  const { supabase, orgId } = await ctx();
  if (!(await loadLead(supabase, orgId, leadId))) return null;
  // One lead has a handful of tasks, so one capped read is enough (and, unlike allRows, keeps the "not set up yet" error distinguishable).
  const { data, error } = await supabase.from("tasks").select(COLS).eq("org_id", orgId).eq("lead_id", leadId)
    .order("created_at", { ascending: false }).order("id").limit(LEAD_TASK_LIMIT);
  check(error);
  return ((data ?? []) as TaskDbRow[]).map((r) => toLeadTask(r));
}

/** Creates a task a person typed in for a lead (no trigger, so any number may exist). null when the lead is not in this organisation. */
export async function liveCreateLeadTask(leadId: string, input: { title: string; dueAt: string | null; priority: Priority; description: string | null }): Promise<LeadTask | null> {
  const { supabase, orgId } = await ctx();
  const v = await loadLead(supabase, orgId, leadId);
  if (!v) return null;
  const made = await insertTask(supabase, orgId, v, { trigger: null, title: input.title, description: input.description ?? "", dueAt: input.dueAt ?? "", priority: input.priority }, "Manual");
  if (!made.task) return null;
  await liveLog({ agent: "b2b", action: `Created follow-up task for ${v.business}` });
  return made.task;
}

/** Edits or completes a task of this lead. null when the task is not one of this lead's in this organisation. */
export async function liveUpdateLeadTask(leadId: string, taskId: string, patch: LeadTaskPatch): Promise<LeadTask | null> {
  if (!UUID.test(leadId) || !UUID.test(taskId)) return null;
  const { supabase, orgId } = await ctx();
  const cur = await supabase.from("tasks").select("id").eq("org_id", orgId).eq("lead_id", leadId).eq("id", taskId).maybeSingle();
  check(cur.error);
  if (!cur.data) return null;
  const change: Record<string, unknown> = {};
  if (patch.title !== undefined) change.title = patch.title;
  if (patch.description !== undefined) change.description = patch.description;
  if (patch.priority !== undefined) change.priority = patch.priority;
  if (patch.status !== undefined) change.status = patch.status;
  if (patch.due !== undefined) change.due_at = patch.due === null ? null : parseDue(patch.due);
  const { data, error } = await supabase.from("tasks").update(change).eq("org_id", orgId).eq("lead_id", leadId).eq("id", taskId).select(COLS);
  if (error?.code === "23505") throw new ConflictError("Another pending follow-up of this kind already exists for this lead");
  check(error);
  const row = ((data ?? []) as TaskDbRow[])[0];
  return row ? toLeadTask(row) : null;
}

/* ---------- after a stage change ---------- */

/** The stage a lead is at now (read before a move, so a move to the same stage creates no task). null when it is not in this organisation. */
export async function leadStageOf(leadId: string): Promise<PipelineStage | null> {
  if (!UUID.test(leadId)) return null;
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("leads").select("stage").eq("org_id", orgId).eq("id", leadId).maybeSingle();
  if (error) return null;
  return data ? asStage((data as { stage: string }).stage) : null;
}

/** Creates the follow-up task for a lead that has just moved INTO `stage` (none for lost). One pending task per lead and stage: a second move into the same
 *  stage while the first task is still pending creates nothing. Never throws: a follow-up is derived help, so a failure here must not fail the stage move
 *  that was already saved. Before the migration is applied it quietly does nothing. */
export async function createStageFollowUp(leadId: string, stage: PipelineStage): Promise<LeadTask | null> {
  try {
    const { supabase, orgId } = await ctx();
    const v = await loadLead(supabase, orgId, leadId);
    if (!v) return null;
    const plan = stageFollowUp({ ...factsOf(v), stage });
    if (!plan) return null;
    const made = await insertTask(supabase, orgId, v, plan, AGENT_NAMES.b2b);
    if (made.created) await liveLog({ agent: "b2b", action: `Created follow-up task for ${v.business} after a move to ${stage}` });
    return made.task ?? null;
  } catch (e) {
    if (!(e instanceof FollowUpsNotSetUpError)) console.error("[b2b] follow-up task not created:", e instanceof Error ? e.name : "error");
    return null;
  }
}

/* ---------- stale leads ---------- */

/** `lastActivityAt` is the lead's most recent recorded activity of either kind (a logged interaction or a stage change, whichever is later). `lastHumanActivityAt` is the
 *  latest logged interaction (null when none was ever logged, which is the case for every older lead), and `basis` says which one the idle days are counted from. */
export interface StaleLead {
  leadId: string; retailerId: string; business: string; stage: PipelineStage; temperature: string | null; daysIdle: number; lastActivityAt: string;
  lastHumanActivityAt: string | null; lastHumanActivityType: ActivityType | null; basis: "human_activity" | "stage_change"; hasRecentTask: boolean;
}
export interface StaleReport { staleDays: number; total: number; shown: number; leads: StaleLead[] }
const LIST_LIMIT = 200;
const chunks = <T,>(a: T[], n: number): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

/** Open leads whose stage has not changed for STALE_DAYS or more, oldest first, and whether each already has a stale-lead task from the last STALE_DAYS days
 *  (open or done), which is what stops a finished task from being recreated on the very next run. */
export async function liveStaleLeads(now = new Date()): Promise<StaleReport> {
  const { supabase, orgId } = await ctx();
  const cutoff = new Date(now.getTime() - STALE_DAYS * 86_400_000).toISOString();
  const { data, error } = await supabase.from("leads").select("id, retailer_id, stage, temperature, last_activity_at").eq("org_id", orgId)
    .not("stage", "in", "(won,lost)").lt("last_activity_at", cutoff).order("last_activity_at", { ascending: true }).order("id").limit(LIST_LIMIT + 1);
  if (error) fail(error);
  const all = ((data ?? []) as { id: string; retailer_id: string; stage: string; temperature: string | null; last_activity_at: string }[]);
  const rows = all.slice(0, LIST_LIMIT);
  if (!rows.length) return { staleDays: STALE_DAYS, total: 0, shown: 0, leads: [] };
  const names = new Map<string, string>();
  for (const ids of chunks([...new Set(rows.map((r) => r.retailer_id))], 100)) {
    const r = await supabase.from("retailers").select("id, business").eq("org_id", orgId).in("id", ids);
    if (r.error) fail(r.error);
    for (const x of (r.data ?? []) as { id: string; business: string }[]) names.set(x.id, x.business);
  }
  const recent = new Set<string>();
  for (const ids of chunks(rows.map((r) => r.id), 100)) {
    const t = await supabase.from("tasks").select("lead_id").eq("org_id", orgId).eq("trigger_key", STALE_TRIGGER).gte("created_at", cutoff).in("lead_id", ids);
    check(t.error);
    for (const x of (t.data ?? []) as { lead_id: string }[]) recent.add(x.lead_id);
  }
  const human = await lastActivityByLead(rows.map((r) => r.id)); // empty before the activity migration is applied: the lead's own date is then all there is
  const leads = rows.flatMap((r): StaleLead[] => {
    const business = names.get(r.retailer_id);
    if (!business) return [];
    const h = human.get(r.id);
    // A logged interaction raises last_activity_at to when it happened, so when the two agree the idle time is measured from the interaction.
    const basis = h && h.at >= r.last_activity_at ? "human_activity" : "stage_change";
    return [{ leadId: r.id, retailerId: r.retailer_id, business, stage: asStage(r.stage), temperature: r.temperature, daysIdle: daysIdle(r.last_activity_at, now), lastActivityAt: r.last_activity_at,
      lastHumanActivityAt: h?.at ?? null, lastHumanActivityType: h?.type ?? null, basis, hasRecentTask: recent.has(r.id) }];
  });
  return { staleDays: STALE_DAYS, total: all.length > LIST_LIMIT ? LIST_LIMIT : all.length, shown: leads.length, leads };
}

export interface StaleRunResult { staleDays: number; stale: number; created: number; alreadyHaveTask: number; deferred: number; tasks: LeadTask[] }

/** Creates one follow-up task for each stale lead that has none from the last STALE_DAYS days (at most MAX_STALE_PER_RUN a time; the rest are reported as deferred
 *  and picked up by the next run). Running it twice in a row creates nothing the second time. A person runs it; nothing schedules it. */
export async function liveCreateStaleFollowUps(now = new Date()): Promise<StaleRunResult> {
  const report = await liveStaleLeads(now);
  const { supabase, orgId } = await ctx();
  const todo = report.leads.filter((l) => !l.hasRecentTask);
  const batch = todo.slice(0, MAX_STALE_PER_RUN);
  const tasks: LeadTask[] = [];
  let already = report.leads.length - todo.length;
  for (const l of batch) {
    const view: LeadView = { leadId: l.leadId, retailerId: l.retailerId, stage: l.stage, temperature: l.temperature, lastActivityAt: l.lastActivityAt, business: l.business, contact: null };
    const contact = await supabase.from("retailers").select("contact").eq("org_id", orgId).eq("id", l.retailerId).maybeSingle();
    view.contact = (contact.data as { contact: string | null } | null)?.contact ?? null;
    const made = await insertTask(supabase, orgId, view, staleFollowUp(factsOf(view), l.daysIdle, now), AGENT_NAMES.b2b);
    if (made.task) tasks.push(made.task); else already++;
  }
  if (tasks.length) await liveLog({ agent: "b2b", action: `Created ${tasks.length} follow-up task${tasks.length === 1 ? "" : "s"} for stale leads` });
  return { staleDays: STALE_DAYS, stale: report.leads.length, created: tasks.length, alreadyHaveTask: already, deferred: todo.length - batch.length, tasks };
}
