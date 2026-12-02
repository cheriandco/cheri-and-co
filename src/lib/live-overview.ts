/** The live dashboard's KPI row and the live B2C and Operations report sections. Pure: no database, no network, no AI.
 *  Every figure is a count of the organisation's own records, read by the caller; a figure that could not be read is `null` and is shown as unavailable, never as zero.
 *  There are no trends, comparisons or charts here: only what is true now. */
import type { Approval, ReportSection, Retailer, Task } from "@/types";
import type { B2cEnquirySummary } from "@/lib/b2c-summary";
import { isOverdue } from "@/lib/overdue";
import { isHotLead, isPendingTask } from "@/lib/task-rules";

export interface LiveKpi {
  id: string;
  label: string;
  /** null = could not be read (not set up or a failed read): shown as "–", never as 0. */
  value: number | null;
  /** One line under the number: the second fact, or why there is no number. */
  note: string;
  href: string;
}

export interface OverviewInput {
  tasks: Task[];
  approvals: Approval[];
  retailers: Retailer[];
  enquiries: B2cEnquirySummary | null;
  /** Won leads waiting for a customer/order handoff; null when it cannot be read. */
  awaitingHandoff: number | null;
  /** null when it cannot be read. */
  customers: number | null;
  now?: Date;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Pending tasks and how many of them are overdue, by the one shared rule. Postponed tasks count as pending. */
export function taskFigures(tasks: Task[], now: Date): { pending: number; overdue: number } {
  const pending = tasks.filter(isPendingTask);
  return { pending: pending.length, overdue: pending.filter((t) => isOverdue(t.dueAt, now)).length };
}

const enquiryNote = (s: B2cEnquirySummary | null): string =>
  !s || s.state === "unavailable" ? "Enquiries are unavailable right now"
  : s.state === "not_set_up" ? "Enquiries are not set up in this database yet"
  : s.state === "empty" ? "No enquiries logged yet"
  : `${plural(s.awaitingApproval, "reply", "replies")} awaiting approval`;

export function liveKpis(i: OverviewInput): LiveKpi[] {
  const now = i.now ?? new Date();
  const t = taskFigures(i.tasks, now);
  const pendingApprovals = i.approvals.filter((a) => a.status === "pending").length;
  const hot = i.retailers.filter(isHotLead).length;
  const e = i.enquiries;
  const readyEnquiries = e && e.state === "ready" ? e : null;
  return [
    { id: "approvals", label: "Pending approvals", value: pendingApprovals, note: "Waiting for a person to decide", href: "/approvals" },
    { id: "tasks", label: "Pending tasks", value: t.pending, note: t.overdue ? `${t.overdue} overdue` : "None overdue", href: "/tasks" },
    { id: "enquiries", label: "Enquiries needing a person", value: readyEnquiries ? readyEnquiries.needingAction : e?.state === "empty" ? 0 : null, note: enquiryNote(e), href: "/b2c" },
    { id: "hot", label: "Hot leads", value: hot, note: `${plural(i.retailers.length, "retailer", "retailers")} tracked`, href: "/b2b" },
    { id: "handoff", label: "Won leads awaiting handoff", value: i.awaitingHandoff, note: i.awaitingHandoff === null ? "Handoff is not set up or unavailable" : "A person links each one to the CRM", href: "/b2b" },
    { id: "customers", label: "Customers", value: i.customers, note: i.customers === null ? "Customers are unavailable right now" : "Across all three agents", href: "/customers" },
  ];
}

const show = (n: number | null, capped = false): string => (n === null ? "–" : `${capped ? "At least " : ""}${n.toLocaleString("en-IN")}`);

/** B2C section of the live Reports page. Counts only; no series. */
export function b2cReportSection(s: B2cEnquirySummary | null): ReportSection {
  const base = { id: "b2c", label: "B2C", series: [] as ReportSection["series"], seriesTitle: "" };
  if (!s || s.state === "unavailable") return { ...base, metrics: [], note: "Customer enquiries are unavailable right now." };
  if (s.state === "not_set_up") return { ...base, metrics: [], note: "Customer enquiries are not set up in this database yet." };
  if (s.state === "empty") return { ...base, metrics: [{ label: "Enquiries logged", value: "0", change: null }], note: "No customer enquiries have been logged yet." };
  const m = (label: string, n: number | null, capped = false) => ({ label, value: show(n, capped), change: null });
  return {
    ...base,
    metrics: [
      m("Enquiries logged", s.total, s.capped),
      m("Need a person", s.needingAction, s.capped),
      m("Awaiting approval", s.awaitingApproval, s.capped),
      m("Replied (recorded by a person)", s.byStatus.replied, s.capped),
      m("Ready to buy, still waiting", s.readyToBuy ? s.readyToBuy.count : null),
      m("Follow-ups overdue", s.followUps ? s.followUps.overdue : null),
    ],
    note: "Counts of the enquiries stored now. “Need a person” is new, draft ready and approved. “Replied” is a person’s own record that they replied outside the app; the app sends nothing. “Ready to buy” is read from the customer’s own words. A follow-up is overdue when its due date is before today (UTC)." + (s.capped ? " The count stops at the first 500 enquiries." : ""),
  };
}

/** Operations section of the live Reports page: shared work across the three agents. Counts only; no series. */
export function operationsReportSection(i: OverviewInput): ReportSection {
  const now = i.now ?? new Date();
  const t = taskFigures(i.tasks, now);
  const m = (label: string, n: number | null) => ({ label, value: show(n), change: null });
  return {
    id: "operations", label: "Operations", series: [], seriesTitle: "",
    metrics: [
      m("Pending tasks", t.pending),
      m("Overdue tasks", t.overdue),
      m("Pending approvals", i.approvals.filter((a) => a.status === "pending").length),
      m("Customers", i.customers),
      m("Won leads awaiting handoff", i.awaitingHandoff),
      m("Hot leads", i.retailers.filter(isHotLead).length),
    ],
    note: "Pending tasks are open or postponed, from every agent and from people. A task is overdue when its due date is before today (UTC). Hot leads exclude won and lost retailers.",
  };
}
