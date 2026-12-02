/** Pure helpers behind the B2B lead screens (B-5): what is shown for an unscored lead, filtering and sorting of the lead list, and display names. No I/O. */
import type { PipelineStage, Retailer } from "@/types";
import { LEAD_SOURCES } from "./validate";
import { daysUntilDue } from "./overdue";

/** A live lead whose score was never saved (older leads, until their retailer is next saved). A score of 0 is a real score; this is not 0. The sample demo has no
 *  `scoring`, so none of its rows is unscored. */
export const isUnscored = (r: Pick<Retailer, "scoring">): boolean => r.scoring !== undefined && !r.scoring.scored;

export const SOURCE_LABELS: Record<string, string> = {
  manual: "Entered by hand", meta_ads: "Meta ads", google_ads: "Google ads", referral: "Referral", field_sales: "Field sales", website: "Website", other: "Other",
};
export const SOURCE_OPTIONS: [string, string][] = LEAD_SOURCES.map((s) => [s, SOURCE_LABELS[s]]);
/** A stored source as text; null means the origin was never recorded (older leads, CSV rows without a source column). */
export const sourceLabel = (s: string | null | undefined): string => (s === undefined ? "Not available yet" : s === null ? "Not recorded" : SOURCE_LABELS[s] ?? s);

export const STAGE_ORDER: PipelineStage[] = ["new", "qualified", "contacted", "interested", "negotiation", "won", "lost"];

export interface LeadFilters { temp: string; stage: string; sort: string }
export const TEMP_OPTIONS = [{ id: "all", label: "All" }, { id: "HOT", label: "Hot" }, { id: "WARM", label: "Warm" }, { id: "COLD", label: "Cold" }, { id: "unscored", label: "Not scored" }];
export const STAGE_OPTIONS = [{ id: "all", label: "Any stage" }, { id: "open", label: "Open" }, ...STAGE_ORDER.map((s) => ({ id: s, label: s.charAt(0).toUpperCase() + s.slice(1) }))];
export const SORT_OPTIONS = [{ id: "all", label: "Newest activity" }, { id: "score", label: "Highest score" }, { id: "name", label: "Name A–Z" }, { id: "stage", label: "Stage" }];

/** Unknown parameter values fall back to "all": a hand-edited URL never hides leads by accident. */
const oneOf = (v: string | undefined, allowed: string[]) => (v && allowed.includes(v) ? v : "all");
export function readFilters(q: { temp?: string; stage?: string; sort?: string }): LeadFilters {
  return { temp: oneOf(q.temp, TEMP_OPTIONS.map((o) => o.id)), stage: oneOf(q.stage, STAGE_OPTIONS.map((o) => o.id)), sort: oneOf(q.sort, SORT_OPTIONS.map((o) => o.id)) };
}

export function filterLeads(rows: Retailer[], f: LeadFilters): Retailer[] {
  return rows.filter((r) => {
    if (f.temp === "unscored" ? !isUnscored(r) : f.temp !== "all" && (isUnscored(r) || r.temperature !== f.temp)) return false; // an unscored lead has no temperature to match
    if (f.stage === "open") return r.stage !== "won" && r.stage !== "lost";
    return f.stage === "all" || r.stage === f.stage;
  });
}

/** Unscored leads sort after every scored one when sorting by score (they have no score, not a low one). Ties keep a stable order by name. */
export function sortLeads(rows: Retailer[], sort: string): Retailer[] {
  const name = (a: Retailer, b: Retailer) => a.business.localeCompare(b.business);
  const at = (r: Retailer) => (r.lastActivityAt ? new Date(r.lastActivityAt).getTime() : 0);
  const out = [...rows];
  if (sort === "score") out.sort((a, b) => (isUnscored(a) === isUnscored(b) ? b.score - a.score || name(a, b) : isUnscored(a) ? 1 : -1));
  else if (sort === "name") out.sort(name);
  else if (sort === "stage") out.sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage) || name(a, b));
  else out.sort((a, b) => at(b) - at(a) || name(a, b));
  return out;
}

/** "2 pending, next due Tomorrow"-style summary pieces for the follow-up column. */
export function followUpText(count: number, nextDue: string | null, now = new Date()): string {
  if (!count) return "";
  const label = `${count} pending`;
  if (!nextDue) return label;
  const days = daysUntilDue(nextDue, now); // the shared rule (src/lib/overdue.ts): whole UTC calendar days, so it agrees with the dashboard and the Tasks page
  if (days === null) return label;
  return days < 0 ? `${label} · overdue` : days === 0 ? `${label} · due today` : `${label} · due in ${days}d`;
}

/* ---------- the lead timeline ---------- */
export type TimelineKind = "interaction" | "stage" | "task";
export interface TimelineEntry { kind: TimelineKind; id: string; at: string; title: string; detail?: string }
export const timelineFilters: { id: "all" | TimelineKind; label: string }[] = [
  { id: "all", label: "Everything" }, { id: "interaction", label: "Interactions" }, { id: "stage", label: "Stage changes" }, { id: "task", label: "Automatic tasks" },
];

const stageName = (s: string | null | undefined) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");
/** How a task came to exist: typed in by a person, or created by the system (and why). Never implies anything was sent. */
export function taskTriggerLabel(trigger: string | null): string {
  if (!trigger) return "Added by you";
  if (trigger === "stale") return "Automatic · stale-lead follow-up";
  if (trigger.startsWith("stage:")) return `Automatic · after the move to ${stageName(trigger.slice(6))}`;
  return "Automatic";
}

interface HistoryLike { kind: "activity" | "stage_change"; id: string; occurredAt: string; label?: string; description?: string; fromStage?: string | null; toStage?: string; lostReason?: string | null }
interface TaskLike { id: string; title: string; trigger: string | null; createdAt: string; description: string | null }

/** One list, newest first, where every entry keeps what it is: a human interaction, a pipeline stage change, or a task the system created. Tasks a person typed in are
 *  not events here (they are in the task list). Equal times keep a stable order. */
export function buildTimeline(history: HistoryLike[], tasks: TaskLike[]): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  for (const h of history) {
    if (h.kind === "activity") out.push({ kind: "interaction", id: h.id, at: h.occurredAt, title: h.label ?? "Interaction", detail: h.description });
    else out.push({
      kind: "stage", id: h.id, at: h.occurredAt, title: h.fromStage ? `Moved from ${stageName(h.fromStage)} to ${stageName(h.toStage)}` : `Lead created at ${stageName(h.toStage)}`,
      detail: h.lostReason ? `Reason: ${h.lostReason}` : undefined,
    });
  }
  for (const t of tasks) if (t.trigger) out.push({ kind: "task", id: t.id, at: t.createdAt, title: `Follow-up task created: ${t.title}`, detail: t.description ?? undefined });
  return out.sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1));
}
