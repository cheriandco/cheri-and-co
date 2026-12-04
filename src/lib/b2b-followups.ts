/** B2B follow-up rules (milestone B-3). Pure and deterministic: no I/O, no AI, no network, no messages. Reuses the existing stage-by-stage "what a sales person
 *  would do next" text (followUpFor in agent-logic.ts) and the saved temperature from B-2 for the priority. It decides WHAT TASK to suggest; it never changes a
 *  lead's stage or score, and a task is only a to-do for a person: nothing is sent to anyone. */
import { followUpFor } from "./agent-logic";
import type { PipelineStage, Priority } from "@/types";

/** A lead is stale when it is still open (not won or lost) and its stage has not changed for this many days. Its last-activity date moves only when someone
 *  changes the stage (the one activity a live lead records today), so "stale" means "no stage change", which is stated wherever it is shown. */
export const STALE_DAYS = 14;
/** At most this many stale-lead tasks are created by one request, so a first run on a large backlog cannot flood the task list. The rest wait for the next run. */
export const MAX_STALE_PER_RUN = 50;

/** Days from the stage change until the follow-up is due. A lost lead gets no task (nothing to chase). */
export const STAGE_DUE_DAYS: Partial<Record<PipelineStage, number>> = { new: 1, qualified: 2, contacted: 3, interested: 2, negotiation: 2, won: 7 };

export const STAGE_TRIGGER_PREFIX = "stage:";
export const STALE_TRIGGER = "stale";
export const stageTrigger = (stage: PipelineStage): string => `${STAGE_TRIGGER_PREFIX}${stage}`;

export interface FollowUpPlan { trigger: string; title: string; description: string; dueAt: string; priority: Priority }

export interface LeadFacts {
  business: string;
  contact: string | null;
  stage: PipelineStage;
  /** The saved temperature (B-2). null when the lead has not been scored. */
  temperature: string | null;
}

const MS_DAY = 86_400_000;
const dueIn = (days: number, now: Date): string => { const d = new Date(now.getTime() + days * MS_DAY); d.setHours(17, 0, 0, 0); return d.toISOString(); };

/** HOT leads are high priority, WARM medium, COLD low. An unscored lead is medium: an unknown is not assumed to be cold or hot. */
export const priorityFor = (temperature: string | null): Priority => (temperature === "HOT" ? "high" : temperature === "COLD" ? "low" : "medium");

const contactFor = (c: string | null): string => (c && c.trim() && !/^not recorded$/i.test(c.trim()) ? c.trim() : "To be confirmed");
const fit = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/** The follow-up to suggest after a lead moves INTO `lead.stage`, or null when none applies (lost). */
export function stageFollowUp(lead: LeadFacts, now = new Date()): FollowUpPlan | null {
  const days = STAGE_DUE_DAYS[lead.stage];
  if (days === undefined) return null;
  const f = followUpFor({ stage: lead.stage, business: lead.business, temperature: "WARM", contact: contactFor(lead.contact) });
  return {
    trigger: stageTrigger(lead.stage), title: fit(f.title, 200), priority: priorityFor(lead.temperature), dueAt: dueIn(days, now),
    description: fit(`${lead.business} moved to "${lead.stage}". ${f.reason}`, 1000),
  };
}

export function daysIdle(lastActivityIso: string, now = new Date()): number {
  return Math.max(0, Math.floor((now.getTime() - new Date(lastActivityIso).getTime()) / MS_DAY));
}

/** Open leads only: a won or lost lead is never stale. */
export function isStale(stage: PipelineStage, lastActivityIso: string, now = new Date(), days = STALE_DAYS): boolean {
  if (stage === "won" || stage === "lost") return false;
  const t = new Date(lastActivityIso).getTime();
  return Number.isFinite(t) && daysIdle(lastActivityIso, now) >= days;
}

/** The task for a stale lead: due today, with the next step the stage calls for as a suggestion. */
export function staleFollowUp(lead: LeadFacts, idleDays: number, now = new Date()): FollowUpPlan {
  const f = followUpFor({ stage: lead.stage, business: lead.business, temperature: "WARM", contact: contactFor(lead.contact) });
  return {
    trigger: STALE_TRIGGER, title: fit(`Check in on ${lead.business}: no activity for ${idleDays} days`, 200), priority: priorityFor(lead.temperature), dueAt: dueIn(0, now),
    description: fit(`${lead.business} has been at "${lead.stage}" for ${idleDays} days with no recorded activity. Suggested next step: ${f.title}.`, 1000),
  };
}

/* ---------- request bodies ---------- */

export interface LeadTaskInput { title: string; due: string | null; priority: Priority; description: string | null }

const text = (v: unknown, max: number): string | null | undefined =>
  v === undefined || v === null || (typeof v === "string" && v.trim() === "") ? null : typeof v === "string" && v.trim().length <= max ? v.trim() : undefined;

/** A new task for a lead: a title (1-200), an optional due date as "Today", "Tomorrow", "This week" or a date, a priority (default medium) and an optional
 *  description (up to 1000). null when anything is invalid. */
export function parseLeadTaskInput(b: Record<string, unknown> | null): LeadTaskInput | null {
  const title = text(b?.title, 200), due = text(b?.due, 60), description = text(b?.description, 1000);
  const priority = b?.priority === undefined ? "medium" : b.priority;
  if (!title || due === undefined || description === undefined || (priority !== "high" && priority !== "medium" && priority !== "low")) return null;
  return { title, due, priority, description };
}

export interface LeadTaskPatch { title?: string; due?: string | null; priority?: Priority; description?: string | null; status?: "open" | "done" | "postponed" }

/** An edit of a lead task: any of title, due, priority, description, status. null when nothing valid is given or anything is invalid. */
export function parseLeadTaskPatch(b: Record<string, unknown> | null): LeadTaskPatch | null {
  if (!b) return null;
  const out: LeadTaskPatch = {};
  if (b.title !== undefined) { const t = text(b.title, 200); if (!t) return null; out.title = t; }
  if (b.due !== undefined) { const d = text(b.due, 60); if (d === undefined) return null; out.due = d; }
  if (b.description !== undefined) { const d = text(b.description, 1000); if (d === undefined) return null; out.description = d; }
  if (b.priority !== undefined) { if (b.priority !== "high" && b.priority !== "medium" && b.priority !== "low") return null; out.priority = b.priority; }
  if (b.status !== undefined) { if (b.status !== "open" && b.status !== "done" && b.status !== "postponed") return null; out.status = b.status; }
  return Object.keys(out).length ? out : null;
}
