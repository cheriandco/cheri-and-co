/** Live data, read and written through the signed-in user's own Supabase session, so Row Level Security applies to
 *  every call. The organisation always comes from the verified session (`orgId`), never from a request. Used only for
 *  organisations that are not flagged is_demo. This covers tasks, approvals, the audit log, agent activity, customers, retailers and leads. */
import { customerIdentityConflict } from "./customer-conflict";
import { assignableMembers, resolveAssignee, type OrgMember } from "./assignment";
import { cache } from "react";
import { AuthError, ConflictError } from "@/lib/auth/access";
import { getAuthUser } from "@/lib/auth/session";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { findProhibitedClaims } from "@/lib/content-agent/claims";
import { LEDGER_PREFIX } from "@/lib/ai/limits";
import { renderPostForApproval, toView } from "@/lib/social/posts";
import { liveFollowUpDraft } from "@/lib/agent-logic";
import { AGENT_NAMES } from "@/lib/agents";
import { followUpChangeText } from "@/lib/task-rules";
import { scoreRetailer } from "@/lib/b2b-scoring";
import { duplicateMessage, findDuplicateCustomer } from "@/lib/customer-duplicates";
import { b2cFollowUpDraft, findOpportunities, type Opportunity } from "@/lib/b2c-opportunities";
import type { CustomerInput, LeadSource, OrderInput, ProductInput, RetailerInput } from "@/lib/validate";
import type { Activity, AgentKey, Approval, ApprovalStatus, AuditEntry, Customer, Deal, Order, OrderStatus, PipelineStage, Product, Retailer, Task } from "@/types";
import type { ReportSection } from "@/types";
import type { SocialPost, SocialPostInput, SocialPostView } from "@/types/social";
import {
  NON_PURCHASE_STATUSES, POSTPONE_LABEL, REVENUE_STATUS, SOCIAL_DB_PLATFORMS, salesReport, parseDue, toActivity, toApproval, toAudit, toCustomer, toDeal, toOrder, toProduct, toRetailer, toSocialPost, toTask,
  type ActivityRow, type ApprovalRow, type AuditRow, type ContentRow, type CustomerRow, type LeadRow, type OrderRow, type ProductRow, type RetailerRow, type TaskRow,
} from "./live-map";
import type { Store } from "./store";

export class LiveError extends Error {}

/** `quiet`: skip the per-record activity line. Used by CSV import, which writes one summary line instead.
 *  `rejectDuplicates`: refuse a customer who shares an email, phone or Instagram handle with another (409). Set by the forms and the API;
 *  CSV import does not set it because it has already checked the whole file the same way. */
export interface WriteOptions { quiet?: boolean; rejectDuplicates?: boolean }

/** One activity line for a whole CSV import. */
export async function liveImportLog(resource: string, created: number): Promise<void> {
  if (created > 0) await liveLog({ agent: resource === "retailers" ? "b2b" : "crm", action: `Imported ${created} ${resource} from a CSV file` });
}

/** Rows fetched per request. The API answers with at most its own max-rows setting (1000 by default), so a plain `.limit(5000)` quietly
 *  returned 1000. Lists are therefore read page by page until they are complete. */
const PAGE_SIZE = 1000;
/** A list longer than this is refused with an error instead of being cut short, so a page never shows a quietly incomplete set. */
export const LIST_CAP = 10_000;

type PageResult = PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>;

/** Reads every row of a query. `page(from, to)` must order by a unique, stable key so pages neither overlap nor skip. */
export async function allRows<T>(page: (from: number, to: number) => PageResult, cap = LIST_CAP): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    if (error) fail(error);
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (out.length > cap) throw new LiveError("Too many records to list in one view");
    if (rows.length < PAGE_SIZE) return out;
  }
}

export async function ctx() {
  const user = await getAuthUser();
  const supabase = await createSupabaseServerClient();
  if (!user?.orgId || !supabase) throw new AuthError(401, "Authentication required");
  return { supabase, orgId: user.orgId, userId: user.id };
}

/** A database error becomes a 403 when Row Level Security or a missing privilege refused it, otherwise a plain error. */
export function fail(error: { code?: string; message: string }): never {
  if (error.code === "42501" || /row-level security|permission denied|not authorized/i.test(error.message))
    throw new AuthError(403, "You do not have permission to do this");
  // The caller sees a fixed message; the server log keeps the true cause (Postgres code and message: no keys, tokens or row data).
  console.error("[db] request failed:", error.code ?? "no code", "|", String(error.message).slice(0, 300));
  throw new LiveError("Database request failed");
}

async function names(supabase: Awaited<ReturnType<typeof ctx>>["supabase"], ids: (string | null)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  const out = new Map<string, string>();
  if (!unique.length) return out;
  const { data } = await supabase.from("profiles").select("id, display_name").in("id", unique);
  for (const p of (data ?? []) as { id: string; display_name: string | null }[]) if (p.display_name) out.set(p.id, p.display_name);
  return out;
}

export async function liveTasks(): Promise<Task[]> {
  const { supabase, orgId } = await ctx();
  const rows = await allRows<TaskRow>((from, to) => supabase.from("tasks").select("id, title, source, due_at, priority, status, assignee_id, related_ref")
    .eq("org_id", orgId).order("created_at", { ascending: false }).order("id").range(from, to));
  const n = await names(supabase, rows.map((r) => r.assignee_id));
  return rows.map((r) => toTask(r, n));
}

export async function liveCreateTask(input: Pick<Task, "title" | "due" | "priority">, from?: Pick<Task, "source" | "href">, opts: WriteOptions = {}): Promise<Task> {
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("tasks").insert({
    org_id: orgId, title: input.title, priority: input.priority, due_at: parseDue(input.due),
    source: from?.source ?? "Manual", related_ref: from?.href ?? null,
  }).select("id, title, source, due_at, priority, status, assignee_id, related_ref").single();
  if (error) fail(error);
  if (!opts.quiet) await liveLog({ agent: "crm", action: `Created task: ${input.title}` });
  return toTask(data as TaskRow, new Map());
}

/** What to tell a person whose task change was refused because it would leave two open follow-ups for the same thing.
 *  tasks_lead_trigger_pending_idx = B2B lead follow-up (B-3 migration); tasks_one_open_b2c_followup = B2C enquiry follow-up (B2C reliability migration).
 *  An index this code does not know gets a neutral sentence rather than a wrong, specific one. */
export function openFollowUpConflict(dbMessage: string): string {
  if (/tasks_one_open_b2c_followup/.test(dbMessage)) return "This enquiry already has an open follow-up. Complete or close that one first";
  if (/tasks_lead_trigger_pending_idx/.test(dbMessage)) return "Another pending follow-up of this kind already exists for the lead";
  return "Another open follow-up already exists for this item";
}

/** Who the signed-in user may assign work to (see ./assignment). */
export async function liveAssignableMembers(): Promise<OrgMember[]> {
  const { supabase, orgId, actor } = await ctxWithActor();
  return assignableMembers(supabase, orgId, actor);
}

async function ctxWithActor() {
  const c = await ctx();
  const u = await getAuthUser();
  return { ...c, actor: { id: c.userId, name: u?.name ?? "You", role: u?.role ?? null } };
}

export async function liveUpdateTask(id: string, patch: Partial<Pick<Task, "status" | "due" | "assignee">> & { assigneeId?: string | null }): Promise<Task | null> {
  // A free-text name is never stored: the table keeps a person's id. Assign with `assigneeId` (a member, yourself, or null to unassign).
  if (patch.assignee !== undefined) throw new ConflictError("Choose a person from the list to assign a task");
  const { supabase, orgId, actor } = await ctxWithActor();
  const change: Record<string, unknown> = {};
  if (patch.assigneeId !== undefined) change.assignee_id = await resolveAssignee(supabase, orgId, actor, patch.assigneeId);
  if (patch.status) change.status = patch.status;
  if (patch.due === POSTPONE_LABEL) {
    // "Postpone" means one day later than the current due date (or tomorrow when there is none), not "no due date".
    const { data: cur, error: curError } = await supabase.from("tasks").select("due_at").eq("org_id", orgId).eq("id", id).maybeSingle();
    if (curError) fail(curError);
    if (!cur) return null;
    const base = (cur as { due_at: string | null }).due_at ? new Date((cur as { due_at: string }).due_at) : new Date();
    change.due_at = new Date(base.getTime() + 86_400_000).toISOString();
  } else if (patch.due !== undefined) change.due_at = parseDue(patch.due);
  if (!Object.keys(change).length) return null;
  const { data, error } = await supabase.from("tasks").update(change).eq("org_id", orgId).eq("id", id)
    .select("id, title, source, due_at, priority, status, assignee_id, related_ref");
  // Reopening a follow-up can hit one of two unique indexes; the wording must name the right one (Postgres puts the index name in the message).
  if (error?.code === "23505") throw new ConflictError(openFollowUpConflict(error.message));
  if (error) fail(error);
  const row = ((data ?? []) as TaskRow[])[0];
  // A change made on the Tasks page leaves the same trail as one made on the owning agent's own screen.
  if (row && (patch.status || patch.due !== undefined)) await recordTaskChange(row, { status: patch.status, dueDate: patch.due !== undefined && row.due_at ? row.due_at.slice(0, 10) : undefined });
  const shown = row ? await names(supabase, [row.assignee_id]) : new Map<string, string>();
  if (row && patch.assigneeId !== undefined) await liveLog({ agent: "crm", action: `${row.assignee_id ? `Assigned the task “${row.title}” to ${shown.get(row.assignee_id) ?? "a team member"}` : `Unassigned the task “${row.title}”`}` });
  return row ? toTask(row, shown) : null;
}

export async function liveApprovals(): Promise<Approval[]> {
  const { supabase, orgId } = await ctx();
  const rows = await allRows<ApprovalRow>((from, to) => supabase.from("approvals").select("id, title, type, generated_by, status, preview, meta, created_at")
    .eq("org_id", orgId).order("created_at", { ascending: false }).order("id").range(from, to));
  return rows.map((r) => toApproval(r));
}

export type LiveDecision =
  | { ok: true; approval: Approval }
  | { ok: false; reason: "not_found" | "not_pending" | "prohibited_claims"; detail?: string[] };

/** The database function does the permission check, the state check and the audit row in one step, and records the
 *  real signed-in user as the actor. The claim guard still runs here before an approval. */
export async function liveDecideApproval(id: string, action: "approve" | "reject" | "edit", note?: string, edits?: { title?: string; preview?: string }): Promise<LiveDecision> {
  const { supabase, orgId } = await ctx();
  if (action === "approve") {
    const { data } = await supabase.from("approvals").select("preview, meta").eq("org_id", orgId).eq("id", id).maybeSingle();
    const row = data as { preview: string; meta: { kind?: string; allowedClaims?: string[] } | null } | null;
    if (row?.meta?.kind === "content_draft" || row?.meta?.kind === "b2b_followup" || row?.meta?.kind === "b2c_followup" || row?.meta?.kind === "b2c_reply" || row?.meta?.kind === "amazon_insight") {
      const violations = findProhibitedClaims(row.preview, row.meta.allowedClaims ?? []);
      if (violations.length) return { ok: false, reason: "prohibited_claims", detail: violations.map((v) => `${v.label}: "${v.match}"`) };
    }
  }
  const { data, error } = await supabase.rpc("decide_approval", { p_id: id, p_action: action, p_note: note ?? null, p_title: edits?.title ?? null, p_preview: edits?.preview ?? null });
  if (error) {
    if (/not found/i.test(error.message)) return { ok: false, reason: "not_found" };
    if (/already decided/i.test(error.message)) return { ok: false, reason: "not_pending" };
    fail(error);
  }
  const approval = toApproval(data as ApprovalRow);
  if (action !== "edit") await syncContentStatus(supabase, orgId, id, action === "approve" ? "approved" : "rejected");
  await liveLog({ agent: approval.generatedBy, action: `${action === "approve" ? "Approved" : action === "reject" ? "Rejected" : "Edited"}: ${approval.title}` });
  return { ok: true, approval };
}

/** Keeps content_items.status in step with the decision on its approval. Best effort: the post's shown status follows the
 *  approval itself, so a failure here cannot make the calendar wrong. */
async function syncContentStatus(supabase: Awaited<ReturnType<typeof ctx>>["supabase"], orgId: string, approvalId: string, status: "approved" | "rejected") {
  try { await supabase.from("content_items").update({ status }).eq("org_id", orgId).eq("approval_id", approvalId); } catch { /* see above */ }
}

// A B2C reply message and its enquiry follow the decision through the b2c_reply_sync trigger on approvals (migration 20261114): same transaction, no best-effort step here.

export async function liveAudit(): Promise<AuditEntry[]> {
  const { supabase, orgId } = await ctx();
  const rows = (await allRows<AuditRow>((from, to) => supabase.from("audit_log").select("id, approval_id, action, actor_id, note, at")
    .eq("org_id", orgId).order("at", { ascending: false }).order("id", { ascending: false }).range(from, to))).reverse(); // oldest first, like the sample store: the Approvals page reverses it
  const n = await names(supabase, rows.map((r) => r.actor_id));
  return rows.map((r) => toAudit(r, n));
}

export async function liveActivity(): Promise<Activity[]> {
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("agent_activity").select("id, agent, action, ref_id, actor_id, created_at")
    .eq("org_id", orgId).order("created_at", { ascending: false }).limit(50);
  if (error) fail(error);
  const rows = (data ?? []) as ActivityRow[];
  const n = await names(supabase, rows.map((r) => r.actor_id));
  return rows.map((r) => toActivity(r, n));
}

/** The history of one customer or retailer: the lines written about that record (agent_activity with its ref), newest first. Never another record's lines, and never another organisation's. */
export async function liveRecordHistory(type: "customer" | "retailer", id: string): Promise<Activity[]> {
  if (!UUID.test(id)) return [];
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("agent_activity").select("id, agent, action, ref_id, actor_id, created_at")
    .eq("org_id", orgId).eq("ref_type", type).eq("ref_id", id).order("created_at", { ascending: false }).limit(50);
  if (error) fail(error);
  const rows = (data ?? []) as ActivityRow[];
  const n = await names(supabase, rows.map((r) => r.actor_id));
  return rows.map((r) => toActivity(r, n));
}

/** Append-only history. A failure to log never undoes the action that was already saved. */
/** One line in an enquiry's history (agent_activity with ref_type "enquiry"). Best effort: history must never fail the action it describes.
 *  The B2C routes and the Tasks page both write through this, so an enquiry's history reads the same wherever the person clicked. */
export async function recordEnquiryHistory(supabase: Awaited<ReturnType<typeof ctx>>["supabase"], orgId: string, userId: string, enquiryId: string, action: string): Promise<void> {
  try { await supabase.from("agent_activity").insert({ org_id: orgId, agent: "b2c", action: action.slice(0, 500), ref_type: "enquiry", ref_id: enquiryId, actor_id: userId }); } catch { /* history is best effort */ }
}

const ENQUIRY_REF = /^\/b2c\?enquiry=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** What a status or due-date change made on the Tasks page leaves behind: an activity-log line for the owning agent, and, for a B2C enquiry follow-up,
 *  the same history entries the B2C route writes. Best effort, never throws. */
async function recordTaskChange(row: TaskRow, change: { status?: "open" | "done" | "postponed"; dueDate?: string }): Promise<void> {
  try {
    const enquiryId = row.source === "B2C enquiry" ? ENQUIRY_REF.exec(row.related_ref ?? "")?.[1] : undefined;
    const text = followUpChangeText(change);
    if (enquiryId) {
      const { supabase, orgId, userId } = await ctx();
      await recordEnquiryHistory(supabase, orgId, userId, enquiryId, text);
      await liveLog({ agent: "b2c", action: `${followUpChangeText({ status: change.status })} for an enquiry` });
      return;
    }
    await liveLog({ agent: row.source === AGENT_NAMES.b2b ? "b2b" : "crm", action: `${text}: ${row.title}` });
  } catch { /* history is best effort */ }
}

/** `ref` ties the line to the record it is about (a customer or a retailer), so that record's own screen can show its own history. Only a real record id is stored. */
export async function liveLog(entry: { agent?: AgentKey; action: string; ref?: { type: "customer" | "retailer"; id: string | null | undefined } }): Promise<void> {
  try {
    const { supabase, orgId, userId } = await ctx();
    const ref = entry.ref && entry.ref.id && UUID.test(entry.ref.id) ? { ref_type: entry.ref.type, ref_id: entry.ref.id } : {};
    await supabase.from("agent_activity").insert({ org_id: orgId, agent: entry.agent ?? null, action: entry.action.slice(0, 500), actor_id: userId, ...ref });
  } catch { /* history is best effort */ }
}

/** The parts of the app's Store that live in the database. Everything else is empty on purpose: a live organisation
 *  never sees sample records. Memoised per request so one page render makes four queries at most. */
export const loadLiveStore = cache(async (): Promise<Store> => {
  const [tasks, approvals, audit, activity, pipeline] = await Promise.all([liveTasks(), liveApprovals(), liveAudit(), liveActivity(), liveRetailersAndDeals()]);
  return { tasks, approvals, audit, activity, deals: pipeline.deals, social: [], retailers: pipeline.retailers, links: {} };
});

/* ---------- Customers, retailers and leads ---------- */

const CUSTOMER_COLS = "id, name, instagram, phone, email, city, interests, created_at";
const RETAILER_COLS = "id, business, location, category, contact, email, phone, instagram, website, qualification, created_at";
const LEAD_COLS = "id, retailer_id, stage, score, temperature, owner_id, last_activity_at";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A customer's purchases are their orders other than cancelled and returned ones (see NON_PURCHASE_STATUSES). */
async function purchaseCounts(supabase: Awaited<ReturnType<typeof ctx>>["supabase"], orgId: string): Promise<Map<string, number>> {
  const orders = await allRows<{ customer_id: string }>((from, to) => supabase.from("orders").select("customer_id").eq("org_id", orgId).not("customer_id", "is", null)
    .not("status", "in", `(${NON_PURCHASE_STATUSES.join(",")})`).order("id").range(from, to));
  const out = new Map<string, number>();
  for (const o of orders) out.set(o.customer_id, (out.get(o.customer_id) ?? 0) + 1);
  return out;
}

/** Every customer of the organisation, for the duplicate check. Read the same way the Customers page reads them. */
const allCustomerRows = (supabase: Awaited<ReturnType<typeof ctx>>["supabase"], orgId: string) =>
  allRows<CustomerRow>((from, to) => supabase.from("customers").select(CUSTOMER_COLS).eq("org_id", orgId).order("created_at", { ascending: false }).order("id").range(from, to));

export async function liveCustomers(): Promise<Customer[]> {
  const { supabase, orgId } = await ctx();
  const rows = await allRows<CustomerRow>((from, to) => supabase.from("customers").select(CUSTOMER_COLS).eq("org_id", orgId)
    .order("created_at", { ascending: false }).order("id").range(from, to));
  const counts = await purchaseCounts(supabase, orgId);
  return rows.map((r) => toCustomer(r, counts.get(r.id) ?? 0));
}

export async function liveCustomer(id: string): Promise<Customer | null> {
  if (!UUID.test(id)) return null; // a malformed id would be a database error, not "not found"
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("customers").select(CUSTOMER_COLS).eq("org_id", orgId).eq("id", id).maybeSingle();
  if (error) fail(error);
  if (!data) return null;
  const counts = await purchaseCounts(supabase, orgId);
  return toCustomer(data as CustomerRow, counts.get(id) ?? 0);
}

export async function liveCreateCustomer(input: CustomerInput, opts: WriteOptions = {}): Promise<Customer> {
  const { supabase, orgId } = await ctx();
  if (opts.rejectDuplicates) {
    const clash = findDuplicateCustomer(await allCustomerRows(supabase, orgId), input);
    if (clash) throw new ConflictError(duplicateMessage(clash));
  }
  const { data, error } = await supabase.from("customers").insert({ org_id: orgId, ...input }).select(CUSTOMER_COLS).single();
  const clash = customerIdentityConflict(error); // the database's identity trigger is the last word, whatever the check above saw
  if (clash) throw clash;
  if (error) fail(error);
  if (!opts.quiet) await liveLog({ agent: "crm", action: `Added customer: ${input.name}`, ref: { type: "customer", id: (data as { id?: string } | null)?.id } });
  return toCustomer(data as CustomerRow, 0);
}

/** Replaces the editable fields of a customer. null when the customer does not exist in this organisation. */
export async function liveUpdateCustomer(id: string, input: CustomerInput, opts: WriteOptions = {}): Promise<Customer | null> {
  if (!UUID.test(id)) return null;
  const { supabase, orgId } = await ctx();
  if (opts.rejectDuplicates) {
    const rows = await allCustomerRows(supabase, orgId);
    const current = rows.find((r) => r.id === id);
    const clash = current ? findDuplicateCustomer(rows, input, { id, current }) : null; // a missing customer falls through to "not found" below
    if (clash) throw new ConflictError(duplicateMessage(clash));
  }
  const { data, error } = await supabase.from("customers").update(input).eq("org_id", orgId).eq("id", id).select(CUSTOMER_COLS);
  const clash = customerIdentityConflict(error);
  if (clash) throw clash;
  if (error) fail(error);
  const row = ((data ?? []) as CustomerRow[])[0];
  if (!row) return null;
  await liveLog({ agent: "crm", action: `Updated customer: ${input.name}`, ref: { type: "customer", id } });
  const counts = await purchaseCounts(supabase, orgId);
  return toCustomer(row, counts.get(id) ?? 0);
}

/** Retailers with their lead. A retailer without a lead row shows as a new, unscored retailer. */
export async function liveRetailersAndDeals(): Promise<{ retailers: Retailer[]; deals: Deal[] }> {
  const { supabase, orgId } = await ctx();
  const [retailers, leads] = await Promise.all([
    allRows<RetailerRow>((from, to) => supabase.from("retailers").select(RETAILER_COLS).eq("org_id", orgId).order("created_at", { ascending: false }).order("id").range(from, to)),
    allRows<LeadRow>((from, to) => supabase.from("leads").select(LEAD_COLS).eq("org_id", orgId).order("last_activity_at", { ascending: false }).order("id").range(from, to)),
  ]);
  const byRetailer = new Map<string, LeadRow>(); // leads are newest first, so the first one seen per retailer is the latest
  for (const lead of leads) if (!byRetailer.has(lead.retailer_id)) byRetailer.set(lead.retailer_id, lead);
  const rows = new Map(retailers.map((x) => [x.id, x]));
  const n = await names(supabase, leads.map((x) => x.owner_id));
  return {
    retailers: retailers.map((x) => toRetailer(x, byRetailer.get(x.id))),
    deals: leads.flatMap((x) => { const rt = rows.get(x.retailer_id); return rt ? [toDeal(x, rt, n)] : []; }),
  };
}

/** Saves the score and temperature the retailer's saved details give, on its lead. Only those two columns are written: never the stage (a score never moves a
 *  lead), and not last_activity_at. Nothing is written when the lead already holds the same values. Scoring is derived data, so a failure here never fails the
 *  retailer write that triggered it: the lead simply stays as it was and is scored the next time the details are saved. */
async function rescoreLead(supabase: Awaited<ReturnType<typeof ctx>>["supabase"], orgId: string, retailer: RetailerRow, lead: LeadRow | undefined): Promise<LeadRow | undefined> {
  if (!lead) return lead;
  const { score, temperature } = scoreRetailer(retailer);
  if (lead.score === score && lead.temperature === temperature) return lead;
  const { data, error } = await supabase.from("leads").update({ score, temperature }).eq("org_id", orgId).eq("id", lead.id).select(LEAD_COLS);
  if (error) { console.error("[db] lead score not saved:", error.code ?? "no code", "|", String(error.message).slice(0, 200)); return lead; }
  return ((data ?? []) as LeadRow[])[0] ?? lead;
}

/** The database function is not there yet (the B2B lead integrity migration has not been applied). */
const rpcMissing = (e: { code?: string; message: string }) => e.code === "PGRST202" || e.code === "42883" || /could not find the function/i.test(e.message);

/** Creates the retailer and its first lead (stage "new", source "manual" unless given; an explicit null stays unknown) in ONE database transaction (create_retailer_with_lead), so a failure
 *  leaves neither. The id is made here, so a retry of this same call changes nothing. Until the migration is applied it falls back to the old two-step write
 *  (the lead can then be missing, shown as a new retailer) and refuses any source other than "manual", which that older schema cannot store. */
export async function liveCreateRetailer(input: RetailerInput, opts: WriteOptions & { source?: LeadSource | null } = {}): Promise<Retailer> {
  const { supabase, orgId } = await ctx();
  const source = opts.source === undefined ? "manual" : opts.source; // omitted = entered by hand; an explicit null (a CSV row with no source) stays unknown
  const made = await supabase.rpc("create_retailer_with_lead", {
    p_org_id: orgId, p_business: input.business, p_location: input.location, p_category: input.category, p_contact: input.contact, p_email: input.email,
    p_phone: input.phone, p_instagram: input.instagram, p_website: input.website, p_qualification: input.qualification, p_source: source, p_id: crypto.randomUUID(),
  });
  let retailer: RetailerRow; let lead: LeadRow | undefined;
  if (made.error) {
    if (!rpcMissing(made.error)) {
      if (made.error.code === "23505") throw new ConflictError("This retailer was already created");
      fail(made.error);
    }
    if (source !== null && source !== "manual") throw new LiveError("Saving a lead source needs the latest database update, which has not been applied yet");
    const { data, error } = await supabase.from("retailers").insert({ org_id: orgId, ...input }).select(RETAILER_COLS).single();
    if (error) fail(error);
    retailer = data as RetailerRow;
    const first = await supabase.from("leads").insert({ org_id: orgId, retailer_id: retailer.id, stage: "new" }).select(LEAD_COLS).single();
    lead = first.error ? undefined : (first.data as LeadRow);
  } else {
    const out = made.data as { retailer: RetailerRow; lead: LeadRow };
    retailer = out.retailer; lead = out.lead;
  }
  lead = await rescoreLead(supabase, orgId, retailer, lead);
  if (!opts.quiet) await liveLog({ agent: "b2b", action: `Added retailer: ${input.business}`, ref: { type: "retailer", id: retailer.id } });
  return toRetailer(retailer, lead);
}

/** Replaces the editable fields of a retailer and re-scores its lead from the saved details (the stage is never touched). null when the retailer is not in this organisation. */
export async function liveUpdateRetailer(id: string, input: RetailerInput): Promise<Retailer | null> {
  if (!UUID.test(id)) return null;
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("retailers").update(input).eq("org_id", orgId).eq("id", id).select(RETAILER_COLS);
  if (error) fail(error);
  const row = ((data ?? []) as RetailerRow[])[0];
  if (!row) return null;
  const leads = await supabase.from("leads").select(LEAD_COLS).eq("org_id", orgId).eq("retailer_id", id).order("last_activity_at", { ascending: false }).limit(1);
  const lead = await rescoreLead(supabase, orgId, row, leads.error ? undefined : ((leads.data ?? []) as LeadRow[])[0]);
  await liveLog({ agent: "b2b", action: `Updated retailer: ${input.business}`, ref: { type: "retailer", id } });
  return toRetailer(row, lead);
}

/** Moves a lead to a stage. The database refuses a move the transition matrix does not allow (P0001, a plain message); that is a conflict, not a fault.
 *  `lostReason` is saved only with a move to "lost" (the column exists once the B2B lead integrity migration is applied). */
export async function liveMoveDeal(id: string, stage: PipelineStage, opts: { lostReason?: string | null } = {}): Promise<Deal | null> {
  if (!UUID.test(id)) return null;
  const { supabase, orgId } = await ctx();
  const change: Record<string, unknown> = { stage, last_activity_at: new Date().toISOString() };
  if (stage === "lost" && opts.lostReason) change.lost_reason = opts.lostReason;
  const { data, error } = await supabase.from("leads").update(change).eq("org_id", orgId).eq("id", id).select(LEAD_COLS);
  if (error?.code === "P0001") throw new ConflictError(error.message);
  if (error) fail(error);
  const lead = ((data ?? []) as LeadRow[])[0];
  if (!lead) return null;
  const { data: rt } = await supabase.from("retailers").select(RETAILER_COLS).eq("org_id", orgId).eq("id", lead.retailer_id).maybeSingle();
  if (!rt) return null;
  const n = await names(supabase, [lead.owner_id]);
  await liveLog({ agent: "crm", action: `Moved ${(rt as RetailerRow).business} to ${stage}`, ref: { type: "retailer", id: lead.retailer_id } });
  return toDeal(lead, rt as RetailerRow, n);
}

/* ---------- Products ---------- */

const PRODUCT_COLS = "id, sku, name, category, price, stock, status, channels, description, image_url, created_at";

/** The table's own column names. The input uses camelCase for the image link; nothing else (never org_id) is passed through. */
const productColumns = (i: ProductInput) => ({
  sku: i.sku, name: i.name, category: i.category, price: i.price, stock: i.stock, status: i.status, channels: i.channels,
  description: i.description, image_url: i.imageUrl,
});

/** Postgres unique_violation: the (org_id, sku) constraint. */
const isDuplicate = (error: { code?: string; message: string }) => error.code === "23505" || /duplicate key/i.test(error.message);

export async function liveProducts(): Promise<Product[]> {
  const { supabase, orgId } = await ctx();
  const rows = await allRows<ProductRow>((from, to) => supabase.from("products").select(PRODUCT_COLS).eq("org_id", orgId)
    .order("created_at", { ascending: false }).order("id").range(from, to));
  return rows.map(toProduct);
}

export async function liveProduct(id: string): Promise<Product | null> {
  if (!UUID.test(id)) return null;
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("products").select(PRODUCT_COLS).eq("org_id", orgId).eq("id", id).maybeSingle();
  if (error) fail(error);
  return data ? toProduct(data as ProductRow) : null;
}

export async function liveCreateProduct(input: ProductInput): Promise<Product> {
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("products").insert({ org_id: orgId, ...productColumns(input) }).select(PRODUCT_COLS).single();
  if (error) {
    if (isDuplicate(error)) throw new ConflictError("A product with this SKU already exists");
    fail(error);
  }
  await liveLog({ agent: "content", action: `Added product: ${input.name}` });
  return toProduct(data as ProductRow);
}

export async function liveUpdateProduct(id: string, input: ProductInput): Promise<Product | null> {
  if (!UUID.test(id)) return null;
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("products").update(productColumns(input)).eq("org_id", orgId).eq("id", id).select(PRODUCT_COLS);
  if (error) {
    if (isDuplicate(error)) throw new ConflictError("A product with this SKU already exists");
    fail(error);
  }
  const row = ((data ?? []) as ProductRow[])[0];
  if (!row) return null;
  await liveLog({ agent: "content", action: `Updated product: ${input.name}` });
  return toProduct(row);
}

/** Deletes one product of the signed-in organisation. The database's delete policy allows owner and admin only; a refusal
 *  or a product that is not in this organisation both match no row, so this returns false and nothing else is touched. */
export async function liveDeleteProduct(id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("products").delete().eq("org_id", orgId).eq("id", id).select("id, name");
  if (error) fail(error);
  const row = ((data ?? []) as { id: string; name: string }[])[0];
  if (!row) return false;
  await liveLog({ agent: "content", action: `Deleted product: ${row.name}` });
  return true;
}

/* ---------- Content calendar / social posts (content_items) ---------- */

const CONTENT_COLS = "id, platform, title, topic, caption, hashtags, creative_brief, image_direction, scheduled_for, status, approval_id, created_at";

/** A post's status follows its approval; the content_items.status column is kept in step but is only the fallback. */
/** An approval and the post it was raised for. `postId` is written into the approval's meta at submit time. */
type ApprovalLink = { status: ApprovalStatus; postId?: string };

async function approvalStatuses(supabase: Awaited<ReturnType<typeof ctx>>["supabase"], orgId: string, rows: ContentRow[]): Promise<Map<string, ApprovalLink>> {
  const ids = [...new Set(rows.map((r) => r.approval_id).filter((x): x is string => !!x))];
  const out = new Map<string, ApprovalLink>();
  if (!ids.length) return out;
  const { data, error } = await supabase.from("approvals").select("id, status, meta").eq("org_id", orgId).in("id", ids);
  if (error) fail(error); // an unreadable approval must not leave a post looking approved
  for (const a of (data ?? []) as { id: string; status: ApprovalStatus; meta: { postId?: unknown } | null }[])
    out.set(a.id, { status: a.status, postId: typeof a.meta?.postId === "string" ? a.meta.postId : undefined });
  return out;
}

/** A post counts as approved or rejected only when an approval raised for this very post says so. Writers can update `content_items`
 *  directly (the table's policy allows it), so the stored status or approval_id alone is never trusted: a post whose status was set by hand,
 *  or that points at some other item's approval, is shown as a draft. */
const viewFor = (r: ContentRow, links: Map<string, ApprovalLink>): SocialPostView => {
  const link = r.approval_id ? links.get(r.approval_id) : undefined;
  const backed = !!link && link.postId === r.id;
  const post = toSocialPost(r);
  return backed ? toView(post, new Date(), link.status) : toView({ ...post, approvalId: undefined, seedStatus: "draft" }, new Date());
};

export async function liveSocialPosts(): Promise<SocialPostView[]> {
  const { supabase, orgId } = await ctx();
  const rows = await allRows<ContentRow>((from, to) => supabase.from("content_items").select(CONTENT_COLS).eq("org_id", orgId)
    .in("platform", [...SOCIAL_DB_PLATFORMS]).order("created_at", { ascending: false }).order("id").range(from, to));
  const statuses = await approvalStatuses(supabase, orgId, rows);
  return rows.map((r) => viewFor(r, statuses));
}

async function loadPost(id: string) {
  const { supabase, orgId } = await ctx();
  if (!UUID.test(id)) return { supabase, orgId, row: null, view: null };
  const { data, error } = await supabase.from("content_items").select(CONTENT_COLS).eq("org_id", orgId).eq("id", id)
    .in("platform", [...SOCIAL_DB_PLATFORMS]).maybeSingle();
  if (error) fail(error);
  const row = (data as ContentRow | null) ?? null;
  return { supabase, orgId, row, view: row ? viewFor(row, await approvalStatuses(supabase, orgId, [row])) : null };
}

const contentColumns = (input: SocialPostInput) => ({
  platform: input.platform, title: input.title, topic: input.topic || null, caption: input.caption || null, hashtags: input.hashtags,
  creative_brief: input.creativeBrief || null, image_direction: input.imageDirection || null,
});

/** A new post is always a draft. The planned date defaults to a week from today, like the demo. */
export async function liveCreateSocialPost(input: SocialPostInput, defaultDate: string, logAs?: string): Promise<SocialPost> {
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("content_items")
    .insert({ org_id: orgId, ...contentColumns(input), scheduled_for: input.scheduledFor ?? defaultDate, status: "draft" }).select(CONTENT_COLS).single();
  if (error) fail(error);
  await liveLog({ agent: "content", action: logAs ?? `Drafted post: ${input.title}` });
  return toSocialPost(data as ContentRow);
}

/** One post of this organisation (any kind the Content module stores), with its approval-backed status. Null when it is not this organisation's. */
export async function liveSocialPost(id: string): Promise<SocialPostView | null> {
  return (await loadPost(id)).view;
}

export type LivePostResult =
  | { ok: true; post: SocialPostView }
  | { ok: false; reason: "not_found" | "invalid_state" | "prohibited_claims"; error: string; detail?: string[] };

/** Only drafts and rejected posts can be edited. Editing makes it a fresh draft with no approval attached. */
export async function liveUpdateSocialPost(id: string, input: SocialPostInput, logAs?: string): Promise<LivePostResult> {
  const { supabase, orgId, row, view } = await loadPost(id);
  if (!row || !view) return { ok: false, reason: "not_found", error: "Post not found." };
  if (view.status !== "draft" && view.status !== "rejected") return { ok: false, reason: "invalid_state", error: "Only drafts and rejected posts can be edited." };
  const change = { ...contentColumns(input), status: "draft", approval_id: null, ...(input.scheduledFor ? { scheduled_for: input.scheduledFor } : {}) };
  const { data, error } = await supabase.from("content_items").update(change).eq("org_id", orgId).eq("id", id).select(CONTENT_COLS);
  if (error) fail(error);
  const saved = ((data ?? []) as ContentRow[])[0];
  if (!saved) return { ok: false, reason: "not_found", error: "Post not found." };
  await liveLog({ agent: "content", action: logAs ?? `Edited draft: ${input.title}` });
  return { ok: true, post: viewFor(saved, new Map()) };
}

/** Claims the draft first (so a double click cannot queue it twice), then queues a pending approval and links it.
 *  The claim guard runs before anything is written. Nothing is published. */
export async function liveSubmitSocialPost(id: string): Promise<LivePostResult> {
  const { supabase, orgId, row, view } = await loadPost(id);
  if (!row || !view) return { ok: false, reason: "not_found", error: "Post not found." };
  if (view.status !== "draft") return { ok: false, reason: "invalid_state", error: "Only drafts can be submitted for approval." };
  if (!view.caption.trim()) return { ok: false, reason: "invalid_state", error: "Add a caption before submitting." };
  const preview = renderPostForApproval(view);
  const violations = findProhibitedClaims(preview, []);
  if (violations.length) {
    return { ok: false, reason: "prohibited_claims", error: "The post contains wording that needs client-approved claims.", detail: violations.map((v) => `${v.label}: "${v.match}"`) };
  }
  const claim = await supabase.from("content_items").update({ status: "pending_approval" }).eq("org_id", orgId).eq("id", id).eq("status", "draft").select("id");
  if (claim.error) fail(claim.error);
  if (!((claim.data ?? []) as unknown[]).length) return { ok: false, reason: "invalid_state", error: "Only drafts can be submitted for approval." };
  const made = await supabase.from("approvals").insert({
    org_id: orgId, title: `${view.title} · ${view.platform} post`, type: "Content", generated_by: "content", status: "pending", preview,
    meta: { kind: "content_draft", subject: view.title, isSample: false, allowedClaims: [], postId: id },
  }).select("id").single();
  if (made.error || !made.data) {
    await supabase.from("content_items").update({ status: "draft" }).eq("org_id", orgId).eq("id", id); // put it back so it can be retried
    fail(made.error ?? { message: "Database request failed" });
  }
  const approvalId = (made.data as { id: string }).id;
  const link = await supabase.from("content_items").update({ approval_id: approvalId }).eq("org_id", orgId).eq("id", id).select(CONTENT_COLS);
  const saved = ((link.data ?? []) as ContentRow[])[0];
  if (link.error || !saved) {
    await undoSubmit(supabase, orgId, id, approvalId);
    if (link.error) fail(link.error);
    return { ok: false, reason: "not_found", error: "Post not found." };
  }
  await liveLog({ agent: "content", action: `Sent "${view.title}" (${view.platform}) for approval` });
  return { ok: true, post: viewFor(saved, new Map<string, ApprovalLink>([[approvalId, { status: "pending", postId: id }]])) };
}

/** The approval was created but could not be linked to its post. The database allows no delete or update of approvals, so
 *  this uses only what is already permitted: put the post back to a draft (it can be resubmitted), and, if the caller may
 *  decide approvals, reject the unlinked approval through decide_approval() so it does not sit in the queue. Anyone else
 *  (staff) leaves a pending approval that no post points to; approving it does nothing. Best effort. */
async function undoSubmit(supabase: Awaited<ReturnType<typeof ctx>>["supabase"], orgId: string, postId: string, approvalId: string) {
  try { await supabase.from("content_items").update({ status: "draft" }).eq("org_id", orgId).eq("id", postId); } catch { /* see above */ }
  try {
    await supabase.rpc("decide_approval", { p_id: approvalId, p_action: "reject", p_note: "Not linked to a post: the submission failed. Please resubmit.", p_title: null, p_preview: null });
  } catch { /* the caller may not be allowed to decide */ }
}

/* ---------- Content & Marketing Agent drafts -> Approvals, and the AI usage ledger ---------- */

export type LiveContentSubmit = { ok: true; approval: Approval } | { ok: false; reason: "duplicate" };

/** Queues an agent-built content draft as a pending approval. Nothing is published. The caller has already run the claim guard; the
 *  same guard runs again when a person approves (liveDecideApproval). An identical pending draft is refused. */
export async function liveSubmitContentApproval(a: { title: string; preview: string; meta: Record<string, unknown> }): Promise<LiveContentSubmit> {
  const { supabase, orgId } = await ctx();
  const dup = await supabase.from("approvals").select("id").eq("org_id", orgId).eq("status", "pending").eq("title", a.title).eq("preview", a.preview).limit(1);
  if (dup.error) fail(dup.error);
  if (((dup.data ?? []) as unknown[]).length) return { ok: false, reason: "duplicate" };
  const made = await supabase.from("approvals").insert({
    org_id: orgId, title: a.title, type: "Content", generated_by: "content", status: "pending", preview: a.preview, meta: a.meta,
  }).select("id, title, type, generated_by, status, preview, meta, created_at").single();
  if (made.error || !made.data) fail(made.error ?? { message: "Database request failed" });
  await liveLog({ agent: "content", action: `Drafted "${a.title}" and sent it for approval (not published)` });
  return { ok: true, approval: toApproval(made.data as ApprovalRow) };
}

/** AI usage ledger, kept as prefixed rows in the existing append-only agent_activity table (no migration, no service role). */
export async function liveAiUsage(sinceIso: string): Promise<{ action: string; at: string }[]> {
  const { supabase, orgId } = await ctx();
  const rows = await allRows<{ action: string; created_at: string }>((from, to) => supabase.from("agent_activity").select("action, created_at")
    .eq("org_id", orgId).like("action", `${LEDGER_PREFIX}%`).gte("created_at", sinceIso).order("created_at").order("id").range(from, to));
  return rows.map((r) => ({ action: r.action, at: r.created_at }));
}

/** Unlike liveLog this THROWS on failure: an AI call whose reservation could not be recorded must not go ahead. */
export async function liveAiRecord(action: string, agent: AgentKey): Promise<void> {
  const { supabase, orgId, userId } = await ctx();
  const { error } = await supabase.from("agent_activity").insert({ org_id: orgId, agent, action: action.slice(0, 500), actor_id: userId });
  if (error) fail(error);
}

/* ---------- Agent suggestions (B2B follow-up) -> Approvals ---------- */

export type LiveQueueResult =
  | { ok: true; approval: Approval }
  | { ok: false; reason: "not_found" | "already_queued" | "prohibited_claims" | "not_eligible"; error: string; detail?: string[] };

/** Queues a plain template follow-up email for one of this organisation's retailers as a pending approval.
 *  Nothing is sent. The text is built here from the saved record (the browser only names the retailer), the claim guard runs
 *  before anything is written, and a retailer that already has a pending follow-up is refused. The signed-in user is recorded
 *  in the activity history (approvals have no created_by column). Two simultaneous requests could both pass the duplicate
 *  check (no unique constraint without a migration); the second is then a visible duplicate that a person rejects. */
export async function liveQueueB2bFollowUp(ref: string): Promise<LiveQueueResult> {
  if (!UUID.test(ref)) return { ok: false, reason: "not_found", error: "Retailer not found." };
  const { supabase, orgId } = await ctx();
  const found = await supabase.from("retailers").select(RETAILER_COLS).eq("org_id", orgId).eq("id", ref).maybeSingle();
  if (found.error) fail(found.error);
  if (!found.data) return { ok: false, reason: "not_found", error: "Retailer not found." };
  const row = found.data as RetailerRow;
  const lead = await supabase.from("leads").select(LEAD_COLS).eq("org_id", orgId).eq("retailer_id", ref).order("last_activity_at", { ascending: false }).limit(1);
  if (lead.error) fail(lead.error);
  const retailer = toRetailer(row, ((lead.data ?? []) as LeadRow[])[0]);

  const draft = liveFollowUpDraft(retailer);
  const violations = findProhibitedClaims(draft.preview, []);
  if (violations.length) {
    return { ok: false, reason: "prohibited_claims", error: "The draft contains wording that needs client-approved claims.", detail: violations.map((v) => `${v.label}: "${v.match}"`) };
  }
  if ((await pendingAgentActions(supabase, orgId)).has(`b2b:${ref}`)) return { ok: false, reason: "already_queued", error: "This is already waiting in Approvals." };

  const made = await supabase.from("approvals").insert({
    org_id: orgId, title: draft.title, type: "B2B outreach", generated_by: "b2b", status: "pending", preview: draft.preview,
    meta: { kind: "b2b_followup", subject: retailer.business, isSample: false, allowedClaims: [], agent: "b2b", ref },
  }).select("id, title, type, generated_by, status, preview, meta, created_at").single();
  if (made.error || !made.data) fail(made.error ?? { message: "Database request failed" });
  await liveLog({ agent: "b2b", action: `Drafted a follow-up email for ${retailer.business} and sent it for approval (not sent to the retailer)` });
  return { ok: true, approval: toApproval(made.data as ApprovalRow) };
}

/** B2C sales opportunities for the organisation, from its saved customers and orders (rules in src/lib/b2c-opportunities.ts). */
export async function liveB2cOpportunities(now: Date = new Date()): Promise<Opportunity[]> {
  const [customers, orders] = await Promise.all([liveCustomers(), liveOrders()]);
  return findOpportunities(customers, orders, now);
}

/** Queues a generic follow-up draft for one customer as a pending approval. Nothing is sent. The browser names only the customer;
 *  the opportunity is recomputed here from the saved orders, so a customer with no current opportunity, with no usable contact
 *  or whose latest order was returned or cancelled is refused. Consent is not recorded anywhere: approval is never proof of it. */
export async function liveQueueB2cFollowUp(ref: string, now: Date = new Date()): Promise<LiveQueueResult> {
  if (!UUID.test(ref)) return { ok: false, reason: "not_found", error: "Customer not found." };
  const { supabase, orgId } = await ctx();
  const found = await supabase.from("customers").select(CUSTOMER_COLS).eq("org_id", orgId).eq("id", ref).maybeSingle();
  if (found.error) fail(found.error);
  if (!found.data) return { ok: false, reason: "not_found", error: "Customer not found." };
  const customer = toCustomer(found.data as CustomerRow, 0);
  const rows = await allRows<OrderRow>((from, to) => supabase.from("orders").select(ORDER_COLS).eq("org_id", orgId).eq("customer_id", ref)
    .order("ordered_at", { ascending: false }).order("id").range(from, to));
  const opp = findOpportunities([customer], rows.map(toOrder), now)[0];
  if (!opp) return { ok: false, reason: "not_eligible", error: "No follow-up is suggested for this customer right now." };
  if (opp.kind === "review_returned") return { ok: false, reason: "not_eligible", error: "This customer's latest order was returned or cancelled. A person should review it; no sales message is drafted." };
  if (!opp.draftable) return { ok: false, reason: "not_eligible", error: "This customer has no usable email or phone, so there is nothing to follow up with. Add contact details first." };

  const draft = b2cFollowUpDraft(customer, opp);
  const violations = findProhibitedClaims(draft.preview, []);
  if (violations.length) {
    return { ok: false, reason: "prohibited_claims", error: "The draft contains wording that needs client-approved claims.", detail: violations.map((v) => `${v.label}: "${v.match}"`) };
  }
  if ((await pendingAgentActions(supabase, orgId)).has(`b2c:${ref}`)) return { ok: false, reason: "already_queued", error: "This is already waiting in Approvals." };

  const made = await supabase.from("approvals").insert({
    org_id: orgId, title: draft.title, type: "B2C Follow-up", generated_by: "b2c", status: "pending", preview: draft.preview,
    meta: { kind: "b2c_followup", subject: customer.name, isSample: false, allowedClaims: [], agent: "b2c", ref, opportunity: opp.kind, orderId: opp.orderId, consentRecorded: false },
  }).select("id, title, type, generated_by, status, preview, meta, created_at").single();
  if (made.error || !made.data) fail(made.error ?? { message: "Database request failed" });
  await liveLog({ agent: "b2c", action: `Drafted a follow-up for ${customer.name} (${opp.kind.replace(/_/g, " ")}) and sent it for approval (not sent to the customer)` });
  return { ok: true, approval: toApproval(made.data as ApprovalRow) };
}

/** "agent:ref" keys that already have a pending approval. */
async function pendingAgentActions(supabase: Awaited<ReturnType<typeof ctx>>["supabase"], orgId: string): Promise<Map<string, string>> {
  const rows = await allRows<ApprovalRow>((from, to) => supabase.from("approvals").select("id, title, type, generated_by, status, preview, meta, created_at")
    .eq("org_id", orgId).eq("status", "pending").order("created_at", { ascending: false }).order("id").range(from, to));
  const out = new Map<string, string>();
  for (const r of rows) {
    const m = r.meta as { kind?: string; agent?: string; ref?: string } | null;
    if ((m?.kind === "b2b_followup" || m?.kind === "b2c_followup") && m.agent && m.ref) out.set(`${m.agent}:${m.ref}`, r.id);
  }
  return out;
}

/** For each "agent:ref" with an agent suggestion: the latest approval and its decision (newest approval wins). */
export async function liveActionLinks(): Promise<Record<string, { approvalId: string; status: Approval["status"] }>> {
  const approvals = await liveApprovals(); // newest first
  const out: Record<string, { approvalId: string; status: Approval["status"] }> = {};
  for (const a of approvals) {
    const m = a.meta;
    if ((m?.kind === "b2c_followup" || m?.kind === "b2b_followup") && m.agent && m.ref) {
      const key = `${m.agent}:${m.ref}`;
      if (!out[key]) out[key] = { approvalId: a.id, status: a.status };
    }
  }
  return out;
}

/* ---------- Orders ---------- */

const ORDER_COLS = "id, customer_id, retailer_id, channel, status, total, line_items, ordered_at";
const isForeignKey = (error: { code?: string; message: string }) => error.code === "23503" || /foreign key/i.test(error.message);

export async function liveOrders(): Promise<Order[]> {
  const { supabase, orgId } = await ctx();
  const rows = await allRows<OrderRow>((from, to) => supabase.from("orders").select(ORDER_COLS).eq("org_id", orgId)
    .order("ordered_at", { ascending: false }).order("id").range(from, to));
  return rows.map(toOrder);
}

export async function liveOrder(id: string): Promise<Order | null> {
  if (!UUID.test(id)) return null;
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("orders").select(ORDER_COLS).eq("org_id", orgId).eq("id", id).maybeSingle();
  if (error) fail(error);
  return data ? toOrder(data as OrderRow) : null;
}

/** A customer or retailer from another organisation is refused by the database's composite foreign key (org_id, id). */
export async function liveCreateOrder(input: OrderInput, opts: WriteOptions = {}): Promise<Order> {
  const { supabase, orgId } = await ctx();
  const row = {
    org_id: orgId, customer_id: input.customerId, retailer_id: input.retailerId, channel: input.channel, status: input.status,
    total: input.total, line_items: input.lineItems, ...(input.orderedAt ? { ordered_at: input.orderedAt } : {}),
  };
  const { data, error } = await supabase.from("orders").insert(row).select(ORDER_COLS).single();
  if (error) {
    if (isForeignKey(error)) throw new ConflictError("Unknown customer or retailer");
    fail(error);
  }
  if (!opts.quiet) await liveLog({ action: `Recorded a ${input.channel} order`, ref: { type: "customer", id: input.customerId } });
  return toOrder(data as OrderRow);
}

export async function liveUpdateOrderStatus(id: string, status: OrderStatus): Promise<Order | null> {
  if (!UUID.test(id)) return null;
  const { supabase, orgId } = await ctx();
  const { data, error } = await supabase.from("orders").update({ status }).eq("org_id", orgId).eq("id", id).select(ORDER_COLS);
  if (error) fail(error);
  const row = ((data ?? []) as OrderRow[])[0];
  if (!row) return null;
  await liveLog({ action: `Marked an order ${status}`, ref: { type: "customer", id: row.customer_id } });
  return toOrder(row);
}

/** The Sales report: delivered orders only, last twelve weeks (six shown, six for comparison). Every matching row is read page by page;
 *  beyond LIST_CAP rows that is an error instead of a quietly short total. */
export async function liveSalesReport(now = new Date()): Promise<ReportSection> {
  const { supabase, orgId } = await ctx();
  const since = new Date(now.getTime() - 12 * 7 * 86_400_000).toISOString();
  const rows = await allRows<{ total: number | string; ordered_at: string }>((from, to) => supabase.from("orders").select("total, ordered_at").eq("org_id", orgId)
    .eq("status", REVENUE_STATUS).gte("ordered_at", since).order("id").range(from, to));
  return salesReport(rows, now);
}

/** Sets or clears the owner of a lead (a member, yourself, or null). Returns the lead's id and the owner's display name, or null when the lead is not in this organisation. */
export async function liveSetLeadOwner(leadId: string, ownerId: string | null): Promise<{ id: string; owner: string } | null> {
  if (!UUID.test(leadId)) return null;
  const { supabase, orgId, actor } = await ctxWithActor();
  const owner = await resolveAssignee(supabase, orgId, actor, ownerId);
  const { data, error } = await supabase.from("leads").update({ owner_id: owner }).eq("org_id", orgId).eq("id", leadId).select("id, owner_id, retailer_id");
  if (error) fail(error);
  const row = ((data ?? []) as { id: string; owner_id: string | null; retailer_id: string }[])[0];
  if (!row) return null;
  const shown = await names(supabase, [row.owner_id]);
  const name = (row.owner_id && shown.get(row.owner_id)) || (row.owner_id === actor.id ? actor.name : row.owner_id ? "a team member" : "Unassigned");
  await liveLog({ agent: "b2b", action: row.owner_id ? `Assigned a lead to ${name}` : "Removed the owner of a lead", ref: { type: "retailer", id: row.retailer_id } });
  return { id: row.id, owner: name };
}
