/** B2C enquiry summary for the dashboard and the Orchestrator. Pure: no database, no network, no AI. It counts what is stored and says what it counted; nothing is
 *  invented, scored or predicted. Nothing here implies a message reached a customer: "approved" is an approver's decision, "replied" is a person's own record.
 *
 *  Definitions (also in docs/B2C_ENQUIRY_COUNTS.md):
 *  - "Needing a person": status new (no reply yet), draft_ready (a draft to review, or a rejected reply to rework) or approved (approved, waiting for a person to send
 *    it and record that). Each is a step only a person can take.
 *  - "Awaiting approval": the reply is with an approver. It is waiting on someone else, so it is counted apart and never as "needing a person".
 *  - Replied and closed enquiries are finished from the team's side and are not "open".
 *  - A follow-up is overdue by the shared rule in src/lib/overdue.ts: its due DATE (UTC) is before today's date (UTC). Due today is not overdue. */
import type { Enquiry, EnquiryStatus } from "@/types/enquiry";
import { ENQUIRY_STATUSES } from "@/types/enquiry";
import { isOverdue } from "@/lib/overdue";

/** The most enquiries one summary reads. A larger organisation sees "at least". */
export const ENQUIRY_SUMMARY_LIMIT = 500;

export const NEEDS_A_PERSON: readonly EnquiryStatus[] = ["new", "draft_ready", "approved"];

export interface WaitingEnquiry { id: string; subject: string; status: EnquiryStatus; since: string }

export type B2cEnquirySummary =
  /** The enquiry migrations have not been applied to this database. */
  | { state: "not_set_up" }
  /** The read failed. Nothing is known. */
  | { state: "unavailable" }
  /** The tables exist and no enquiry has been logged. */
  | { state: "empty" }
  | {
      state: "ready";
      total: number;
      /** True when the read hit its row limit, so every count is "at least". */
      capped: boolean;
      byStatus: Record<EnquiryStatus, number>;
      needingAction: number;
      awaitingApproval: number;
      /** The enquiry that has needed a person the longest (oldest last activity among those), or null when none needs one. */
      longestWaiting: WaitingEnquiry | null;
      /** Null when the follow-ups could not be read: the enquiry counts stay valid, the follow-up figures are simply absent. */
      followUps: { open: number; overdue: number } | null;
      /** Of the enquiries needing a person, how many have customer wording that says they are ready to buy (read from their messages, never stored). Null when not read. */
      readyToBuy: { count: number; first: WaitingEnquiry | null } | null;
    };

type Row = Pick<Enquiry, "id" | "status" | "subject" | "lastMessageAt">;

/** readyIds: ids whose customer wording says ready to buy, or null when that could not be read. Only enquiries that need a person are counted, oldest first. */
export function summarizeEnquiries(rows: Row[], followUps: { dueAt: string | null }[] | null, now: Date, limit = ENQUIRY_SUMMARY_LIMIT, readyIds: ReadonlySet<string> | null = null): B2cEnquirySummary {
  if (!rows.length) return { state: "empty" };
  const byStatus = Object.fromEntries(ENQUIRY_STATUSES.map((s) => [s, 0])) as Record<EnquiryStatus, number>;
  for (const r of rows) if (r.status in byStatus) byStatus[r.status]++;
  const waiting = rows.filter((r) => NEEDS_A_PERSON.includes(r.status))
    .sort((a, b) => a.lastMessageAt.localeCompare(b.lastMessageAt) || a.id.localeCompare(b.id))[0];
  const ready = readyIds === null ? null : rows.filter((r) => NEEDS_A_PERSON.includes(r.status) && readyIds.has(r.id))
    .sort((a, b) => a.lastMessageAt.localeCompare(b.lastMessageAt) || a.id.localeCompare(b.id));
  return {
    state: "ready",
    total: rows.length,
    capped: rows.length >= limit,
    byStatus,
    needingAction: NEEDS_A_PERSON.reduce((n, s) => n + byStatus[s], 0),
    awaitingApproval: byStatus.awaiting_approval,
    longestWaiting: waiting ? { id: waiting.id, subject: waiting.subject, status: waiting.status, since: waiting.lastMessageAt } : null,
    followUps: followUps === null ? null : { open: followUps.length, overdue: followUps.filter((f) => isOverdue(f.dueAt, now)).length },
    readyToBuy: ready === null ? null : { count: ready.length, first: ready[0] ? { id: ready[0].id, subject: ready[0].subject, status: ready[0].status, since: ready[0].lastMessageAt } : null },
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One honest sentence for the Orchestrator's B2C line. It states only what was read. */
export function b2cEnquiryHeadline(s: B2cEnquirySummary | null): string {
  if (!s || s.state === "unavailable") return "Customer enquiries are unavailable right now";
  if (s.state === "not_set_up") return "Customer enquiries are not set up in this database yet";
  if (s.state === "empty") return "No customer enquiries logged yet";
  const atLeast = s.capped ? "At least " : "";
  const waitingOn = `${s.byStatus.new} new, ${s.byStatus.draft_ready} to review, ${s.byStatus.approved} approved to send`;
  const head = s.needingAction === 0 && s.awaitingApproval === 0
    ? `${atLeast}${plural(s.total, "enquiry", "enquiries")} logged, none waiting on you`
    : `${atLeast}${plural(s.needingAction, "enquiry needs", "enquiries need")} a person (${waitingOn}), ${s.awaitingApproval} awaiting approval`;
  return s.followUps && s.followUps.overdue > 0 ? `${head}, ${plural(s.followUps.overdue, "follow-up", "follow-ups")} overdue` : head;
}
