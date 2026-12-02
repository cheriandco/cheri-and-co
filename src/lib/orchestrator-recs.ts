/** Deterministic recommendations for a live organisation's Orchestrator. Pure: no database, no network, no AI.
 *
 *  Metrics versus recommendations: every number here was read from the organisation's own records and is carried in `evidence`; the title and reason are a rule's
 *  suggestion about what to do with it. A suggestion never creates, sends or changes anything: a person acts on it (and may turn it into a task).
 *  Nothing is predicted, scored or invented. A signal that could not be read (null) produces no recommendation, never a guessed one.
 *
 *  Duplicates: B2C replies waiting for an approver are already covered by the cross-agent "Clear N pending approvals" recommendation, so they get none of their own;
 *  overdue B2C follow-ups are counted once, in the B2C recommendation, and are excluded from the general overdue-tasks count. */
import type { Suggestion } from "@/lib/agent-logic";
import type { B2cEnquirySummary } from "@/lib/b2c-summary";

export const MAX_RECOMMENDATIONS = 6;

const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 } as const;

/** Recommendations from the actual B2C enquiry data. Empty unless the summary was read and has enquiries. */
export function b2cRecommendations(s: B2cEnquirySummary | null): Suggestion[] {
  if (!s || s.state !== "ready") return [];
  const out: Suggestion[] = [];
  const by = s.byStatus;
  // A customer ready to buy is the nearest thing to a conversion the data can show: it goes first and points at the oldest such enquiry.
  if (s.readyToBuy && s.readyToBuy.count > 0) {
    const r = s.readyToBuy;
    out.push({
      key: "b2c-ready-to-buy", agent: "b2c", priority: "high", due: "Today",
      title: `Reply to ${n(r.count, "customer who is", "customers who are")} ready to buy`,
      reason: "Their own wording says they are ready to buy and a person has not finished the reply. Open the one waiting longest first.",
      href: r.first ? `/b2c?enquiry=${r.first.id}` : "/b2c",
      evidence: `${n(r.count, "enquiry", "enquiries")} needing a person read as ready to buy`,
    });
  }
  if (by.new > 0) out.push({
    key: "b2c-new", agent: "b2c", priority: "high", due: "Today", href: "/b2c?status=new",
    title: `Draft replies for ${n(by.new, "new enquiry", "new enquiries")}`,
    reason: "No reply has been started. Drafts are made from the catalogue and go to an approver before anyone sends them.",
    evidence: `${n(by.new, "enquiry", "enquiries")} with status New`,
  });
  if (by.draft_ready > 0) out.push({
    key: "b2c-draft-ready", agent: "b2c", priority: "medium", due: "Today", href: "/b2c?status=draft_ready",
    title: `Review ${n(by.draft_ready, "draft reply", "draft replies")} and send to approval`,
    reason: "A draft is waiting for a person to read, edit and submit it (or a rejected reply needs reworking).",
    evidence: `${n(by.draft_ready, "enquiry", "enquiries")} with status Draft ready`,
  });
  if (by.approved > 0) out.push({
    key: "b2c-approved", agent: "b2c", priority: "high", due: "Today", href: "/b2c?status=approved",
    title: `Send ${n(by.approved, "approved reply", "approved replies")} and record it`,
    reason: "An approver has approved the wording. The app sends nothing: a person sends it outside the app and then records that it was sent.",
    evidence: `${n(by.approved, "enquiry", "enquiries")} with status Approved`,
  });
  if (s.followUps && s.followUps.overdue > 0) out.push({
    key: "b2c-overdue-followups", agent: "b2c", priority: "high", due: "Today", href: "/tasks",
    title: `Clear ${n(s.followUps.overdue, "overdue enquiry follow-up", "overdue enquiry follow-ups")}`,
    reason: "A follow-up on a customer enquiry is past its due date. Do it, postpone it, or mark it done.",
    evidence: `${s.followUps.overdue} of ${n(s.followUps.open, "open enquiry follow-up", "open enquiry follow-ups")} past their due date`,
  });
  return out;
}

/** Operational signals from other agents' records. null means "not read": no recommendation. */
export interface OperationalSignals {
  /** Won leads waiting for a person to hand them over to the CRM (B2B). */
  awaitingHandoff: number | null;
  /** Open tasks past their due date, not counting B2C enquiry follow-ups (those are in the B2C recommendation). */
  overdueTasks: number | null;
}

export function operationalRecommendations(sig: OperationalSignals): Suggestion[] {
  const out: Suggestion[] = [];
  if (sig.awaitingHandoff && sig.awaitingHandoff > 0) out.push({
    key: "b2b-handoff", agent: "b2b", priority: "medium", due: "This week", href: "/b2b",
    title: `Hand ${n(sig.awaitingHandoff, "won lead", "won leads")} over to the CRM`,
    reason: "A won lead has no customer record linked yet. A person links or creates it; nothing is created automatically.",
    evidence: `${n(sig.awaitingHandoff, "won lead", "won leads")} awaiting handoff`,
  });
  if (sig.overdueTasks && sig.overdueTasks > 0) out.push({
    key: "crm-overdue-tasks", agent: "crm", priority: "high", due: "Today", href: "/tasks",
    title: `Clear ${n(sig.overdueTasks, "overdue task", "overdue tasks")}`,
    reason: "Tasks past their due date. Complete, postpone or close each one.",
    evidence: `${n(sig.overdueTasks, "open task", "open tasks")} past their due date`,
  });
  return out;
}

/** Existing rule-based suggestions plus the new ones: one list, no duplicate key, nothing that is already an open task with the same title,
 *  most urgent first (stable inside a priority), at most MAX_RECOMMENDATIONS. */
export function mergeRecommendations(base: Suggestion[], extra: Suggestion[], openTaskTitles: ReadonlySet<string>, max = MAX_RECOMMENDATIONS): Suggestion[] {
  const seen = new Set<string>();
  const out: Suggestion[] = [];
  for (const s of [...extra, ...base]) {
    if (seen.has(s.key) || openTaskTitles.has(s.title)) continue;
    seen.add(s.key);
    out.push(s);
  }
  return out.map((s, i) => ({ s, i })).sort((a, b) => PRIORITY_ORDER[a.s.priority] - PRIORITY_ORDER[b.s.priority] || a.i - b.i).map((x) => x.s).slice(0, max);
}
