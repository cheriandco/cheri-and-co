/** B2B sales report (milestone B-6): the report's shape, its date window and the percentage rules. Pure functions; the counting itself is done by the database
 *  function public.b2b_sales_report (see docs/B2B_SALES_REPORT.md for every definition).
 *
 *  Missing is not zero: a rate whose denominator is 0 is `null` ("not available"), never 0% or 100%. */
import type { PipelineStage } from "@/types";
import { STALE_DAYS } from "./b2b-followups";
import type { ActivityType } from "./b2b-activities";
import { daysUntilDue, isOverdue } from "./overdue";
import { isHotLead } from "./task-rules";

export type BucketSize = "day" | "week" | "month";
export type TemperatureClass = "HOT" | "WARM" | "COLD" | "other" | "unscored";
export type StageCounts = Record<PipelineStage, number>;
export type TemperatureCounts = Record<TemperatureClass, number>;
export type TypeCounts = Record<ActivityType, number>;
export type ReachedStage = Exclude<PipelineStage, "lost">;

export interface DimensionGroup { key: string | null; label: string | null; count: number; by_stage: StageCounts; by_temperature: TemperatureCounts }
export interface SourceGroup { source: string | null; count: number; by_stage: StageCounts; by_temperature: TemperatureCounts }
export interface SalesReport {
  generated_at: string;
  window: { from: string | null; to: string | null; bucket: BucketSize };
  pipeline: { total: number; open: number; closed: number; by_stage: StageCounts; by_temperature: TemperatureCounts };
  sources: SourceGroup[];
  conversion: {
    cohort_total: number; won: number; lost: number; open: number; leads_with_history: number; leads_without_history: number;
    reached: Record<ReachedStage, number>; outcomes_in_window: { won: number; lost: number };
  };
  ageing: {
    open_leads: number; stale_days: number; stale: number; without_logged_interaction: number;
    time_in_stage: { d0_7: number; d8_14: number; d15_30: number; d31_plus: number; unknown: number };
    idle: { d0_7: number; d8_14: number; d15_30: number; d31_plus: number };
    avg_days_in_stage: Record<"new" | "qualified" | "contacted" | "interested" | "negotiation", number | null>;
    tasks: { pending: number; overdue: number; no_due_date: number; due_next_7_days: number; oldest_overdue_days: number | null; by_kind: { stage: number; stale: number; manual: number } };
  };
  activity: { total: number; leads_touched: number; by_type: TypeCounts; trend: { bucket: string; total: number; by_type: TypeCounts }[] };
  categories: { groups: DimensionGroup[]; distinct: number };
  locations: { groups: DimensionGroup[]; distinct: number };
}

/** A percentage with its working shown, so the page can never print a rate without its denominator. `value` is null when the denominator is 0. */
export interface Rate { numerator: number; denominator: number; value: number | null }
export function rate(numerator: number, denominator: number): Rate {
  return { numerator, denominator, value: denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : null };
}
export const rateText = (r: Rate): string => (r.value === null ? "Not available (no leads to measure)" : `${r.value}% (${r.numerator} of ${r.denominator})`);

/** Won leads out of the leads that reached a final outcome (won + lost). Open leads are not in the denominator: they have not had the chance to convert. */
export const winRate = (won: number, lost: number): Rate => rate(won, won + lost);
/** Share of a cohort that has already closed as won. */
export const wonShareOfCohort = (won: number, cohort: number): Rate => rate(won, cohort);

/** Stage-to-stage conversion from the "reached" funnel: of the leads that reached stage A, how many reached the next stage. History-based, so leads with no
 *  history are not in it (the report says how many there are). */
export const FUNNEL: ReachedStage[] = ["new", "qualified", "contacted", "interested", "negotiation", "won"];
export function funnelSteps(reached: Record<ReachedStage, number>): { from: ReachedStage; to: ReachedStage; rate: Rate }[] {
  return FUNNEL.slice(0, -1).map((from, i) => ({ from, to: FUNNEL[i + 1], rate: rate(reached[FUNNEL[i + 1]], reached[from]) }));
}

/** Conversion by source, over the leads created in the window. A source with no closed leads has no win rate (not 0%). */
export function sourceConversion(g: SourceGroup): { won: number; lost: number; open: number; winRate: Rate } {
  const won = g.by_stage.won, lost = g.by_stage.lost;
  return { won, lost, open: g.count - won - lost, winRate: winRate(won, lost) };
}
/** Below this many closed leads a win rate is shown with a "small sample" note rather than presented as a trend. */
export const MIN_CLOSED_FOR_RATE = 5;
export const sparse = (won: number, lost: number): boolean => won + lost < MIN_CLOSED_FOR_RATE;

// ---- the date window ----------------------------------------------------------------------------------------------------------------------------------------

export const PRESETS = [{ id: "30d", label: "Last 30 days", days: 30 }, { id: "90d", label: "Last 90 days", days: 90 }, { id: "365d", label: "Last 12 months", days: 365 }, { id: "all", label: "All time", days: 0 }] as const;
export type PresetId = (typeof PRESETS)[number]["id"] | "custom";
export interface ReportWindow { preset: PresetId; from: string | null; to: string | null; bucket: BucketSize; invalid?: string }

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A calendar date (UTC) as a Date, or null when it is not a real date. */
export function parseDay(v: string | undefined | null): Date | null {
  if (!v || !DAY.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v ? null : d;
}
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400000);
/** The bucket that suits the span, unless the caller chose one. */
export function defaultBucket(from: Date | null, to: Date | null, now: Date): BucketSize {
  const days = from ? ((to ?? now).getTime() - from.getTime()) / 86400000 : 3650;
  return days <= 31 ? "day" : days <= 200 ? "week" : "month";
}

/** Reads ?range=30d|90d|365d|all|custom&from=YYYY-MM-DD&to=YYYY-MM-DD&bucket=day|week|month. "to" is the last day INCLUDED (sent to the database as the next midnight,
 *  because the database treats its end as exclusive). The default is the last 90 days. A bad custom range is reported in `invalid` and falls back to the default. */
export function readWindow(q: { range?: string; from?: string; to?: string; bucket?: string }, now = new Date()): ReportWindow {
  const startOfToday = new Date(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
  const bucketChoice = q.bucket === "day" || q.bucket === "week" || q.bucket === "month" ? q.bucket : null;
  const preset = PRESETS.find((p) => p.id === q.range);
  const fallback = (invalid?: string): ReportWindow => {
    const from = addDays(startOfToday, -89);
    return { preset: "90d", from: from.toISOString(), to: null, bucket: bucketChoice ?? defaultBucket(from, null, now), ...(invalid ? { invalid } : {}) };
  };
  if (q.range === "custom" || (!preset && (q.from || q.to))) {
    const f = q.from ? parseDay(q.from) : null, t = q.to ? parseDay(q.to) : null;
    if ((q.from && !f) || (q.to && !t)) return fallback("Dates must be real calendar dates written YYYY-MM-DD.");
    if (!f && !t) return fallback("Enter a start date, an end date or both.");
    if (f && t && t < f) return fallback("The end date is before the start date.");
    const toExclusive = t ? addDays(t, 1) : null;
    return { preset: "custom", from: f ? f.toISOString() : null, to: toExclusive ? toExclusive.toISOString() : null, bucket: bucketChoice ?? defaultBucket(f, toExclusive, now) };
  }
  if (!preset) return fallback();
  if (preset.days === 0) return { preset: "all", from: null, to: null, bucket: bucketChoice ?? "month" };
  const from = addDays(startOfToday, -(preset.days - 1));
  return { preset: preset.id, from: from.toISOString(), to: null, bucket: bucketChoice ?? defaultBucket(from, null, now) };
}

/** The window as plain words for the page. */
export function describeWindow(w: ReportWindow): string {
  const day = (iso: string) => iso.slice(0, 10);
  if (!w.from && !w.to) return "All time";
  if (w.from && !w.to) return `From ${day(w.from)} to today`;
  const lastDay = w.to ? day(addDays(new Date(w.to), -1).toISOString()) : "";
  return w.from ? `${day(w.from)} to ${lastDay}` : `Up to ${lastDay}`;
}

export const REPORT_STALE_DAYS = STALE_DAYS;
export const hasAnyData = (r: SalesReport): boolean => r.pipeline.total > 0 || r.activity.total > 0 || r.ageing.tasks.pending > 0;

/* ---- The agreed definitions, as pure TypeScript ------------------------------------------------------------------------------------------------------------
 *  The database function counts these inside the database. Until its correction ships (a separate, approved migration), it still compares due INSTANTS and counts
 *  every HOT lead including won and lost ones. These helpers state the definition the whole application uses, so the report, the dashboard and the Orchestrator can
 *  be checked against one rule, and the corrected SQL can be tested against them. */

/** Overdue and undated pending tasks, by the application's one rule (src/lib/overdue.ts): a pending task is overdue when its due DATE (UTC) is before today's
 *  date (UTC); due today is not overdue; no date is never overdue. `dueNext7Days` is today through today + 6 (UTC dates), so overdue, due soon and undated never leave a gap. `oldestOverdueDays` is whole calendar days (UTC) past due for the oldest overdue task, or null. */
export function taskWorkload(tasks: { dueAt: string | null }[], now: Date = new Date()): { pending: number; overdue: number; noDueDate: number; dueNext7Days: number; oldestOverdueDays: number | null } {
  let overdue = 0, noDueDate = 0, dueNext7Days = 0, oldest: number | null = null;
  for (const t of tasks) {
    if (!t.dueAt) { noDueDate++; continue; }
    const days = daysUntilDue(t.dueAt, now);
    if (days !== null && days >= 0 && days < 7) dueNext7Days++; // today through today + 6 (UTC dates)
    if (!isOverdue(t.dueAt, now)) continue;
    overdue++;
    const past = -(days ?? 0);
    if (oldest === null || past > oldest) oldest = past;
  }
  return { pending: tasks.length, overdue, noDueDate, dueNext7Days, oldestOverdueDays: oldest };
}

/** Leads that are hot AND still in play: scored, HOT, and not won or lost. An unscored lead is never hot, whatever its saved temperature says (the report's
 *  "unscored" class), and a won or lost lead is never an active hot lead. */
export function activeHotCount(leads: { stage: PipelineStage; temperature: string | null; score: number | null }[]): number {
  return leads.filter((l) => l.score !== null && isHotLead({ stage: l.stage, temperature: l.temperature as "HOT" | "WARM" | "COLD" })).length;
}
