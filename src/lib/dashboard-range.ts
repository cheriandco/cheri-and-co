/** Demo dashboard figures for a chosen date range. Pure: no database, no clock.
 *
 *  The sample KPI row stores one weekly figure and the figure for the previous week. For another range the value AND the previous-period value are scaled together
 *  and the percentage change is worked out from the two scaled numbers, so the delta, the comparison text and the headline always agree.
 *  Stock figures (a total at a point in time, such as the customer count) do not scale with the window; they keep their weekly change and say so. */
import type { Kpi } from "@/types";

export type DashboardRange = "today" | "7d" | "30d" | "90d" | "custom";

export const RANGE_FACTOR: Record<DashboardRange, number> = { today: 0.14, "7d": 1, "30d": 4.1, "90d": 11.5, custom: 1 };

const COMPARED_WITH: Record<DashboardRange, string> = {
  today: "yesterday",
  "7d": "in the previous 7 days",
  "30d": "in the previous 30 days",
  "90d": "in the previous 90 days",
  custom: "in the previous period",
};

/** Flow figures (counts of things that happened in the window). Everything else is either a stock or computed live. */
export const FLOW_KPIS = new Set(["b2c", "b2b", "opp", "content"]);

export const asRange = (r: string | null | undefined): DashboardRange => (r && r in RANGE_FACTOR ? (r as DashboardRange) : "7d");

const fmt = (n: number) => n.toLocaleString("en-US");
const pct = (value: number, prior: number) => Math.round(((value - prior) / prior) * 1000) / 10;

export function rangeKpi(k: Kpi, range: string | null | undefined): Kpi {
  const r = asRange(range);
  if (k.prior === undefined) return k; // not a comparison figure (pending approvals carries its own text)
  if (!FLOW_KPIS.has(k.id)) return { ...k, comparison: `vs ${fmt(k.prior)} a week ago · 7-day change, demo aggregate` };
  const f = RANGE_FACTOR[r];
  if (f === 1) return { ...k, comparison: `vs ${fmt(k.prior)} ${COMPARED_WITH[r]}` };
  const value = Math.max(1, Math.round(k.value * f));
  const prior = Math.max(1, Math.round(k.prior * f));
  return { ...k, value, change: pct(value, prior), comparison: `vs ${fmt(prior)} ${COMPARED_WITH[r]}` };
}

export const rangeKpis = (kpis: Kpi[], range: string | null | undefined): Kpi[] => kpis.map((k) => rangeKpi(k, range));
