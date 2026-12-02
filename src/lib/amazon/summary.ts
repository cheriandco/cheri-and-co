/** A-1: a read-only summary of the stored Amazon insights, for the dashboard and the Orchestrator. Pure: no database, no network.
 *  It uses only fields that exist on `amazon_insights` today (severity, status, kind, title, summary, recommendation, created_at). Nothing is invented or scored. */
import type { InsightRow } from "./repo";
import type { AmazonEnvironment } from "./config";

export type InsightSeverity = InsightRow["severity"];
export type InsightStatus = InsightRow["status"];

/** Most urgent first. `act` means a person should look at it now; `watch` is worth keeping an eye on; `info` is for context. */
export const SEVERITY_RANK: Record<InsightSeverity, number> = { act: 3, watch: 2, info: 1 };

export interface TopInsight {
  id: string; kind: string; severity: InsightSeverity; title: string; summary: string; recommendation: string; createdAt: string;
}

/** What the dashboard and the Orchestrator know about Amazon, and why they might not know more. The four non-"ready" states are kept apart on purpose. */
export type AmazonSummary =
  /** The seller account is not configured on the server, so there is no environment to read. */
  | { state: "not_configured"; message: string }
  /** The Amazon migration has not been applied to this database. */
  | { state: "tables_missing"; environment: AmazonEnvironment }
  /** The read failed (database error, expired session). Nothing is known. */
  | { state: "unavailable" }
  /** The tables exist and the read worked, but there are no insights. */
  | { state: "empty"; environment: AmazonEnvironment; simulated: boolean }
  | {
      state: "ready"; environment: AmazonEnvironment; simulated: boolean;
      total: number;
      /** True when the read hit its row limit, so `total` is "at least". */
      capped: boolean;
      bySeverity: Record<InsightSeverity, number>;
      byStatus: Record<InsightStatus, number>;
      /** Insights nobody has sent to Approvals or dismissed yet: the ones still waiting for a person to look. */
      open: number;
      /** The most urgent open insight, or null when every insight has been sent on or dismissed. */
      top: TopInsight | null;
    };

/** The row limit of `AmazonRepo.insights()`. */
export const INSIGHT_READ_LIMIT = 200;

/** Open insights only (status `draft`), most urgent severity first, newest first within a severity. Ties beyond that fall back to the id so the choice is stable. */
export function pickTopInsight(rows: InsightRow[]): TopInsight | null {
  const open = rows.filter((r) => r.status === "draft");
  if (!open.length) return null;
  const [t] = [...open].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  return { id: t.id, kind: t.kind, severity: t.severity, title: t.title, summary: t.summary, recommendation: t.recommendation, createdAt: t.createdAt };
}

export function summarizeInsights(rows: InsightRow[], environment: AmazonEnvironment, limit = INSIGHT_READ_LIMIT): AmazonSummary {
  const simulated = environment === "sandbox";
  if (!rows.length) return { state: "empty", environment, simulated };
  const bySeverity: Record<InsightSeverity, number> = { act: 0, watch: 0, info: 0 };
  const byStatus: Record<InsightStatus, number> = { draft: 0, submitted: 0, dismissed: 0 };
  for (const r of rows) { if (r.severity in bySeverity) bySeverity[r.severity]++; if (r.status in byStatus) byStatus[r.status]++; }
  return { state: "ready", environment, simulated, total: rows.length, capped: rows.length >= limit, bySeverity, byStatus, open: byStatus.draft, top: pickTopInsight(rows) };
}

/** One honest sentence for the Orchestrator's Amazon line. It states only what was read; it never implies activity that did not happen. */
export function amazonHeadline(s: AmazonSummary | null): string {
  if (!s || s.state === "unavailable") return "Amazon insights are unavailable right now";
  if (s.state === "not_configured") return "Amazon is not connected: the seller account is not configured on the server";
  if (s.state === "tables_missing") return "Amazon is not set up in this database yet";
  const tag = s.simulated ? " (simulated sandbox data)" : "";
  if (s.state === "empty") return `Amazon is set up but has no insights yet${tag}`;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const head = `${s.capped ? "At least " : ""}${plural(s.open, "open insight")}, ${s.bySeverity.act} needing action${tag}`;
  return s.top ? `${head}. Most urgent: ${s.top.title}` : `${head}. Every insight has been sent on or dismissed`;
}
