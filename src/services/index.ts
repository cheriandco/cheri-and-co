/** Service boundary. Pages and API routes call these; components never touch
 *  mock data. To move to Supabase, re-implement the bodies here only. */
import * as m from "@/mocks/data";
import { authRequired } from "@/lib/auth/mode";
import { ROLE_LABEL } from "@/lib/auth/roles";
import { ConflictError, ServiceUnavailableError, isLiveOrg } from "@/lib/auth/access";
import { getAuthUser } from "@/lib/auth/session";
import { CONTENT_SAMPLE_NOTE, contentPacks, contentProducts } from "@/mocks/content-samples";
import { findProhibitedClaims } from "@/lib/content-agent/claims";
import { runContentAgent, type ContentRunInput } from "@/lib/content-agent";
import { runContentAgentFromParts } from "@/lib/content-agent/ai";
import { LIVE_CONTENT_NOTE, liveContentProducts } from "@/lib/content-agent/live-source";
import { aiPartsAllowed } from "./content-ai";
import { DISCOVERY_NOTE, discoveryCandidates, type DiscoveryCandidate } from "@/mocks/agent-samples";
import { amazonActionFor, buildSuggestions, scoreCandidate, temperatureFor, type Suggestion } from "@/lib/agent-logic";
import { AGENT_NAMES, STAGE_LABELS } from "@/lib/agents";
import { renderDraft } from "@/lib/content-agent/render";
import type { CustomerInput, LeadSource, OrderInput, ProductInput, RetailerInput } from "@/lib/validate";
import {
  liveCreateCustomer, liveCreateProduct, liveCreateRetailer, liveImportLog, liveQueueB2bFollowUp, liveQueueB2cFollowUp, liveB2cOpportunities, liveActionLinks, liveUpdateCustomer, liveUpdateRetailer, liveCreateSocialPost, liveCreateTask, liveCustomer, liveCustomers, liveDecideApproval,
  liveCreateOrder, liveMoveDeal, liveSalesReport, liveOrder, liveOrders, liveProduct, liveProducts, liveSocialPosts, liveSubmitContentApproval, liveSubmitSocialPost, liveUpdateOrderStatus, liveUpdateProduct, liveDeleteProduct, liveUpdateSocialPost, liveUpdateTask, liveAssignableMembers, liveSetLeadOwner, liveRecordHistory,
} from "./live";
import type { WriteOptions } from "./live";
import type { OrgMember } from "./assignment";
import { createStageFollowUp, leadStageOf } from "./b2b-followups";
import { leadSource, pendingFollowUps } from "./b2b-lead-view";
import type { ActivityInput } from "@/lib/b2b-activities";
import { liveHandoffsForCustomer, liveHandoffSummary } from "./b2b-handoff";
import { liveLeadActivities, liveRecordActivity, recentActivityCount, type TimelineEntry } from "./b2b-activities";
import { commitDemoOp, readStore, writableStore, type CommitResult, type Store } from "./store";
import { newOpId, type DemoOp } from "@/lib/demo-ops";
import { getAmazonSummary } from "./amazon-summary";
import { amazonHeadline, type AmazonSummary } from "@/lib/amazon/summary";
import { getB2cEnquirySummary } from "./b2c-summary";
import { getOverdueTaskCount } from "./task-signals";
import { b2cRecommendations, duplicateLeadRecommendations, escalationRecommendations, mergeRecommendations, missingInformationRecommendations, operationalRecommendations } from "@/lib/orchestrator-recs";
import { b2cReportSection, liveKpis, operationsReportSection, type OverviewInput } from "@/lib/live-overview";
import { isHotLead, isPendingTask } from "@/lib/task-rules";
import { isOverdue } from "@/lib/overdue";
import { rangeKpis } from "@/lib/dashboard-range";
import { b2cEnquiryHeadline, type B2cEnquirySummary } from "@/lib/b2c-summary";
import type { Product, Order, OrderStatus,
  Activity, AgentKey, Approval, AuditEntry, Conversation, Customer, DashboardSummary, Deal, PipelineStage,
  ReportSection, Retailer, Task,
} from "@/types";
import type { ContentDraft, ContentPack, ContentProduct } from "@/types/content-agent";
import type { SocialPost, SocialPostInput, SocialPostView } from "@/types/social";
import { addDays, isoDate, renderPostForApproval, sampleMetricsFor, toView } from "@/lib/social/posts";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

const nowIso = () => new Date().toISOString();
/** A demo action that could not be stored: the signed demo cookie is full. Everything else a demo action can refuse is a normal result. */
function demoStateProblem(r: Extract<CommitResult, { ok: false }>): never {
  if (r.reason === "demo_unavailable") throw new ServiceUnavailableError("Demo changes are unavailable because the demo is not configured on this server.");
  if (r.reason === "demo_full") throw new ConflictError("This demo session has reached its limit. Use Reset demo to start again.");
  throw new ConflictError("That change could not be saved in the demo (it contains characters the demo cannot store).");
}

/** Sample records belong to the demo only. A live organisation gets `empty` instead, so sample and real data never mix. */
async function sampleOr<T>(empty: T, real: () => T | Promise<T>): Promise<T> {
  return (await isLiveOrg()) ? empty : real();
}

/** The counts the live KPI row and the live reports share. Every read is read-only and failure-tolerant: a figure that cannot be read is null, never 0. */
async function liveOverviewInput(store: Store): Promise<OverviewInput> {
  const [enquiries, handoff, customers] = await Promise.all([getB2cEnquirySummary(), liveHandoffSummary(), liveCustomers().then((c) => c.length, () => null)]);
  return { tasks: store.tasks, approvals: store.approvals, retailers: store.retailers, enquiries, awaitingHandoff: handoff?.awaiting ?? null, customers };
}

export async function getDashboardSummary(range = "7d"): Promise<DashboardSummary> {
  await tick();
  const store = await readStore();
  if (await isLiveOrg()) {
    const overview = await liveOverviewInput(store);
    return {
      kpis: [], funnel: liveFunnel(store.deals), trend: { "7d": [], "30d": [], "90d": [] }, agents: [], enquiries: [], retailers: store.retailers.slice(0, 5), content: [], amazon: [],
      amazonLive: await getAmazonSummary(), // read-only; never throws, a failed read becomes a state the card shows
      b2cLive: overview.enquiries, // read-only; never throws, same
      liveKpis: liveKpis(overview),
      approvals: store.approvals.filter((a) => a.status === "pending").slice(0, 3),
      tasks: store.tasks.filter(isPendingTask).slice(0, 4),
    };
  }
  return {
    kpis: rangeKpis(m.kpis.map((k) => k.id === "appr" ? { ...k, value: store.approvals.filter((a) => a.status === "pending").length } : k), range),
    funnel: m.funnel,
    trend: m.trend,
    agents: m.agents,
    enquiries: m.enquiries,
    retailers: store.retailers.slice(0, 5),
    content: m.contentItems.slice(0, 5),
    approvals: store.approvals.filter((a) => a.status === "pending").slice(0, 3),
    amazon: m.amazonRows.slice(0, 4),
    tasks: store.tasks.filter((t) => t.status === "open").slice(0, 4),
  };
}

export async function getCurrentUser() {
  if (!authRequired()) return m.currentUser;
  const u = await getAuthUser();
  return { name: u?.name ?? "Guest", role: u?.role ? ROLE_LABEL[u.role] : "No role assigned", email: u?.email ?? "" };
}
export async function getAgents() { await tick(); return sampleOr([], () => m.agents); }
export async function getEnquiries() { await tick(); return sampleOr([], () => m.enquiries); }
export async function getConversations(): Promise<Conversation[]> { await tick(); return sampleOr([], () => m.conversations); }
export async function getCustomers(): Promise<Customer[]> { await tick(); return (await isLiveOrg()) ? liveCustomers() : m.customers; }
export async function getCustomer(id: string) { await tick(); return (await isLiveOrg()) ? liveCustomer(id) : (m.customers.find((c) => c.id === id) ?? null); }
export async function getRetailers(): Promise<Retailer[]> { await tick(); return (await readStore()).retailers; }
export async function getRetailer(id: string) { await tick(); return (await readStore()).retailers.find((r) => r.id === id) ?? null; }
export async function getProducts(): Promise<Product[]> { await tick(); return (await isLiveOrg()) ? liveProducts() : m.products; }
export async function getProduct(id: string): Promise<Product | null> { await tick(); return (await isLiveOrg()) ? liveProduct(id) : (m.products.find((p) => p.id === id) ?? null); }
export async function getContent() { await tick(); return sampleOr([], () => m.contentItems); }
export async function getBrandRules() { await tick(); return sampleOr([], () => m.brandRules); }
export async function getNotifications() { await tick(); return sampleOr([], () => m.notifications); }
/** One customer's own history (live organisations). The demo's sample feed is not tied to a customer, so the demo returns all of it, as before. */
export async function getCustomerActivity(id: string): Promise<Activity[]> {
  return (await isLiveOrg()) ? liveRecordHistory("customer", id) : (await readStore()).activity;
}

export async function getActivities(): Promise<Activity[]> { await tick(); return (await readStore()).activity; }

/** Records what an agent or a person did, newest first, so every agent shows up in one shared history. */
function logActivity(s: Store, entry: Omit<Activity, "id" | "at">) {
  s.activity.unshift({ id: `ac-${crypto.randomUUID().slice(0, 8)}`, at: "Just now", ...entry });
  if (s.activity.length > 200) s.activity.length = 200;
}
export async function getAmazon() {
  await tick();
  return sampleOr({ rows: [], competitors: [], reviews: [], pricing: [], listings: [] },
    () => ({ rows: m.amazonRows, competitors: m.amazonCompetitors, reviews: m.amazonReviews, pricing: m.amazonPricing, listings: m.amazonListings }));
}

export async function getTasks(): Promise<Task[]> { await tick(); return (await readStore()).tasks; }
export async function createTask(input: Pick<Task, "title" | "due" | "priority" | "assignee">, from?: Pick<Task, "source" | "href">, opts?: WriteOptions): Promise<Task> {
  if (await isLiveOrg()) return liveCreateTask(input, from, opts);
  const op: DemoOp = {
    k: "tc", n: newOpId(), at: nowIso(), ti: input.title.slice(0, 200), du: (input.due || "Unscheduled").slice(0, 60), pr: input.priority,
    as: (input.assignee || "Anika").slice(0, 60), so: (from?.source ?? "Manual").slice(0, 60), hr: from?.href ?? "/tasks",
  };
  const r = await commitDemoOp(op); // recorded in the visitor's signed cookie; the same pending task is never created twice
  if (!r.ok) return demoStateProblem(r);
  return r.task!;
}
export async function updateTask(id: string, patch: Partial<Pick<Task, "status" | "due" | "assignee">> & { assigneeId?: string | null }): Promise<Task | null> {
  if (await isLiveOrg()) return liveUpdateTask(id, patch);
  if (patch.status === undefined && patch.due === undefined && patch.assignee === undefined) return (await readStore()).tasks.find((x) => x.id === id) ?? null;
  const op: DemoOp = { k: "tu", n: newOpId(), at: nowIso(), id, ...(patch.status !== undefined ? { st: patch.status } : {}), ...(patch.due !== undefined ? { du: patch.due } : {}), ...(patch.assignee !== undefined ? { as: patch.assignee } : {}) };
  const r = await commitDemoOp(op);
  if (!r.ok) return r.reason === "not_found" ? null : demoStateProblem(r as Extract<CommitResult, { reason: "demo_full" | "invalid" | "demo_unavailable" }>);
  return r.task ?? null;
}

/** Sets or clears a lead's owner (live organisations only). null when the lead is not found or in demo mode. */
export async function setLeadOwner(leadId: string, ownerId: string | null): Promise<{ id: string; owner: string } | null> { return (await isLiveOrg()) ? liveSetLeadOwner(leadId, ownerId) : null; }

/** The people the signed-in user may assign work to. Empty in the demo, which has its own name picker. */
export async function getAssignableMembers(): Promise<OrgMember[]> { return (await isLiveOrg()) ? liveAssignableMembers() : []; }

export async function getApprovals(): Promise<Approval[]> { await tick(); return (await readStore()).approvals; }
export async function getAuditLog(): Promise<AuditEntry[]> { return (await readStore()).audit; }
export type DecisionResult =
  | { ok: true; approval: Approval }
  | { ok: false; reason: "not_found" | "not_pending" | "prohibited_claims"; detail?: string[] };

/** Records a human decision. Only pending approvals can be decided, and failed attempts write no audit entry.
 *  Approving never executes, sends or publishes anything: status simply becomes "approved". */
export async function decideApproval(
  id: string,
  action: "approve" | "reject" | "edit",
  actor: string,
  note?: string,
  edits?: { title?: string; preview?: string },
): Promise<DecisionResult> {
  if (await isLiveOrg()) return liveDecideApproval(id, action, note, edits); // actor = the signed-in user, set by the database
  const op: DemoOp = {
    k: "ad", n: newOpId(), at: nowIso(), id, ac: action, // the decision is attributed to the sample founder: the signed-in user's identity never goes into the demo cookie
    ...(note ? { nt: note.slice(0, 500) } : {}),
    ...(action === "edit" && edits?.title ? { ti: edits.title } : {}),
    ...(action === "edit" && edits?.preview ? { pv: edits.preview } : {}),
  };
  const r = await commitDemoOp(op); // a repeated decision is a success that changes nothing; a conflicting one is "not_pending"
  if (r.ok) return { ok: true, approval: r.approval! };
  if (r.reason === "not_found" || r.reason === "not_pending") return { ok: false, reason: r.reason };
  if (r.reason === "prohibited_claims") return { ok: false, reason: "prohibited_claims", detail: r.detail };
  return demoStateProblem(r as Extract<CommitResult, { reason: "demo_full" | "invalid" | "demo_unavailable" }>);
}

/** The records the content agent can draft from. Demo: the built-in SAMPLE records. Live organisation: its own catalogue (no packs yet). */
export async function getContentSamples(): Promise<{ products: ContentProduct[]; packs: ContentPack[]; note: string }> {
  await tick();
  if (await isLiveOrg()) return { products: liveContentProducts(await liveProducts()), packs: [], note: LIVE_CONTENT_NOTE };
  return { products: contentProducts, packs: contentPacks, note: CONTENT_SAMPLE_NOTE };
}

export type SubmitResult =
  | { ok: true; approval: Approval; draft: ContentDraft }
  | { ok: false; reason: "invalid" | "blocked" | "duplicate"; error: string; draft?: ContentDraft };

/** Regenerates the draft on the server (the browser's copy is never trusted) and queues it as "Pending review".
 *  Nothing is published: the queue entry is a request for a human decision. */
export async function submitContentDraft(input: ContentRunInput): Promise<SubmitResult> {
  const { products, packs } = await getContentSamples();
  // AI-written text sent back by the browser is used only when AI is allowed for this user; it is re-validated and re-guarded on the
  // server and no model call is made. Otherwise the server regenerates the template draft, as before.
  const ai = input.aiParts ? await aiPartsAllowed() : { allowed: false, model: "" };
  const run = ai.allowed ? runContentAgentFromParts(input, products, packs, ai.model) : runContentAgent(input, products, packs);
  if (!run.ok) return { ok: false, reason: "invalid", error: run.error };
  const { draft } = run;
  if (draft.blocked) return { ok: false, reason: "blocked", error: "The draft has blocking issues and cannot be submitted.", draft };
  const preview = renderDraft(draft);
  const title = `${draft.subject.name} · content pack`;
  const meta = {
    kind: "content_draft" as const, subject: draft.subject.name, isSample: draft.subject.isSample, allowedClaims: contentClaimsFor(input, products, packs),
    ...(draft.generator === "openai" && draft.ai ? { aiAssisted: true, aiModel: draft.ai.model, aiPromptVersion: draft.ai.promptVersion } : {}),
  };
  if (await isLiveOrg()) {
    const made = await liveSubmitContentApproval({ title, preview, meta });
    return made.ok ? { ok: true, approval: made.approval, draft } : { ok: false, reason: "duplicate", error: "An identical draft is already waiting for review.", draft };
  }
  const store = await writableStore();
  if (store.approvals.some((x) => x.status === "pending" && x.title === title && x.preview === preview))
    return { ok: false, reason: "duplicate", error: "An identical draft is already waiting for review.", draft };
  const approval: Approval = {
    id: `a-${crypto.randomUUID().slice(0, 8)}`, title, type: "Content", generatedBy: "content", created: "just now",
    status: "pending", preview, tone: "rose", meta,
  };
  store.approvals.unshift(approval);
  return { ok: true, approval, draft };
}

function contentClaimsFor(input: ContentRunInput, products: ContentProduct[], packs: ContentPack[]): string[] {
  const t = input.target;
  const rec = t.type === "product" ? products.find((x) => x.id === t.id) : packs.find((x) => x.id === t.id);
  return rec ? [...rec.approvedClaims] : [];
}

/* ---------- Social media (Content & Marketing Agent). Demo only: nothing is ever posted anywhere. ---------- */

export async function getSocialPosts(): Promise<SocialPostView[]> {
  await tick();
  if (await isLiveOrg()) return liveSocialPosts();
  const s = await readStore();
  const today = new Date();
  return s.social.map((p) => toView(p, today, p.approvalId ? s.approvals.find((a) => a.id === p.approvalId)?.status : undefined));
}

export async function createSocialPost(input: SocialPostInput): Promise<SocialPost> {
  if (await isLiveOrg()) return liveCreateSocialPost(input, isoDate(addDays(new Date(), 7)));
  const { scheduledFor, ...rest } = input;
  const post: SocialPost = {
    id: `sp-${crypto.randomUUID().slice(0, 8)}`, ...rest, isSample: false, tone: "rose",
    scheduledFor: scheduledFor ?? isoDate(addDays(new Date(), 7)),
  };
  (await writableStore()).social.unshift(post);
  return post;
}

export type SocialResult =
  | { ok: true; post: SocialPostView }
  | { ok: false; reason: "not_found" | "invalid_state" | "prohibited_claims"; error: string; detail?: string[] };

const viewOf = (s: Awaited<ReturnType<typeof writableStore>>, p: SocialPost): SocialPostView =>
  toView(p, new Date(), p.approvalId ? s.approvals.find((a) => a.id === p.approvalId)?.status : undefined);

/** Edit is allowed while the post is a draft or was rejected. Editing resets it to a fresh draft. */
export async function updateSocialPost(id: string, input: SocialPostInput): Promise<SocialResult> {
  if (await isLiveOrg()) return liveUpdateSocialPost(id, input);
  const s = await writableStore();
  const p = s.social.find((x) => x.id === id);
  if (!p) return { ok: false, reason: "not_found", error: "Post not found." };
  const status = viewOf(s, p).status;
  if (status !== "draft" && status !== "rejected") return { ok: false, reason: "invalid_state", error: "Only drafts and rejected posts can be edited." };
  const { scheduledFor, ...rest } = input;
  Object.assign(p, rest, scheduledFor ? { scheduledFor, dayOffset: undefined } : {});
  p.approvalId = undefined;
  p.seedStatus = "draft";
  return { ok: true, post: viewOf(s, p) };
}

/** Queues the post as a pending approval. The claim guard runs first, and nothing is published. */
export async function submitSocialPost(id: string): Promise<SocialResult> {
  if (await isLiveOrg()) return liveSubmitSocialPost(id);
  const s = await writableStore();
  const p = s.social.find((x) => x.id === id);
  if (!p) return { ok: false, reason: "not_found", error: "Post not found." };
  if (viewOf(s, p).status !== "draft") return { ok: false, reason: "invalid_state", error: "Only drafts can be submitted for approval." };
  if (!p.caption.trim()) return { ok: false, reason: "invalid_state", error: "Add a caption before submitting." };
  const preview = renderPostForApproval(p);
  const violations = findProhibitedClaims(preview, []);
  if (violations.length) {
    return { ok: false, reason: "prohibited_claims", error: "The post contains wording that needs client-approved claims.", detail: violations.map((v) => `${v.label}: "${v.match}"`) };
  }
  const approval: Approval = {
    id: `a-${crypto.randomUUID().slice(0, 8)}`, title: `${p.title} · ${p.platform} post`, type: "Content", generatedBy: "content",
    created: "just now", status: "pending", preview, tone: "rose",
    meta: { kind: "content_draft", subject: p.title, isSample: true, allowedClaims: [] },
  };
  s.approvals.unshift(approval);
  p.approvalId = approval.id;
  logActivity(s, { actor: "Content & Marketing Agent", text: `Sent "${p.title}" (${p.platform}) for approval (simulated)`, agent: "content" });
  return { ok: true, post: viewOf(s, p) };
}

/** "Publishes" an approved post in the simulation only. No platform is contacted. */
export async function simulatePublishSocialPost(id: string): Promise<SocialResult> {
  if (await isLiveOrg()) return { ok: false, reason: "invalid_state", error: "Publishing is not available. This app never posts to a platform; publish by hand outside the app." };
  const s = await writableStore();
  const p = s.social.find((x) => x.id === id);
  if (!p) return { ok: false, reason: "not_found", error: "Post not found." };
  if (viewOf(s, p).status !== "approved") return { ok: false, reason: "invalid_state", error: "Only approved posts can be simulated as published." };
  p.simulatedPublished = true;
  p.metrics = sampleMetricsFor(p.id);
  logActivity(s, { actor: "Anika", text: `Simulated publishing of "${p.title}" (${p.platform}). Nothing was posted.`, agent: "content" });
  return { ok: true, post: viewOf(s, p) };
}

export async function getDeals(): Promise<Deal[]> { await tick(); return (await readStore()).deals; }
/** Moves a deal to a stage. In a live organisation the database enforces the transition matrix (see the B2B lead integrity migration) and `lostReason` is stored with a move to "lost". */
export async function moveDeal(id: string, stage: PipelineStage, opts: { lostReason?: string | null } = {}): Promise<Deal | null> {
  if (await isLiveOrg()) {
    const before = await leadStageOf(id);
    const moved = await liveMoveDeal(id, stage, opts);
    // A move INTO a new stage suggests the next follow-up (B-3). Never fails the move; does nothing until the follow-up migration is applied.
    if (moved && before !== null && before !== stage) await createStageFollowUp(id, stage);
    return moved;
  }
  const r = await commitDemoOp({ k: "dm", n: newOpId(), at: nowIso(), id, st: stage });
  if (!r.ok) return r.reason === "not_found" ? null : demoStateProblem(r as Extract<CommitResult, { reason: "demo_full" | "invalid" | "demo_unavailable" }>);
  return r.deal ?? null;
}

/** A lead's sales activity history, newest first (live organisations only; null in demo mode or when the lead is not found). `includeStages` merges the stage changes,
 *  each marked kind "stage_change" so they stay distinguishable from human interactions. */
export async function getLeadActivities(leadId: string, opts: { includeStages?: boolean; limit?: number } = {}): Promise<TimelineEntry[] | null> {
  return (await isLiveOrg()) ? liveLeadActivities(leadId, opts) : null;
}
/** Records a human activity on a lead (live organisations only). Nothing is sent to anyone. */
export async function recordLeadActivity(leadId: string, input: ActivityInput) {
  return (await isLiveOrg()) ? liveRecordActivity(leadId, input) : null;
}

/** Pending follow-up tasks per lead, for the lead list (live organisations only; empty otherwise or before the follow-up migration). */
export async function getPendingFollowUps(): Promise<Record<string, { count: number; nextDue: string | null }>> {
  return (await isLiveOrg()) ? Object.fromEntries(await pendingFollowUps()) : {};
}
/** Where a lead came from (live only): the stored source, null when never recorded, undefined when it cannot be known yet. */
export async function getLeadSource(leadId: string): Promise<string | null | undefined> {
  return (await isLiveOrg()) ? leadSource(leadId) : undefined;
}

export async function getReports(): Promise<ReportSection[]> {
  // Live organisations get Sales (from their delivered orders), B2C and Operations (counts of their own records). Every other section is an illustrative sample and is not shown.
  if (await isLiveOrg()) {
    const overview = await liveOverviewInput(await readStore());
    return [await liveSalesReport(), b2cReportSection(overview.enquiries), operationsReportSection(overview)];
  }
  await tick();
  const overdueSample = (await readStore()).tasks.filter((t) => isPendingTask(t) && isOverdue(t.dueAt)).length; // the same rule and the same tasks the Tasks page shows
  const s = (label: string, seriesTitle: string, vals: number[], metrics: ReportSection["metrics"]): ReportSection => ({
    id: label.toLowerCase().replace(/[^a-z]+/g, "-"),
    label,
    metrics,
    seriesTitle,
    series: ["Wk 1", "Wk 2", "Wk 3", "Wk 4", "Wk 5", "Wk 6"].map((l, i) => ({ label: l, value: vals[i] })),
  });
  return [
    s("Sales", "Revenue by week (₹ thousand)", [182, 204, 198, 236, 251, 289], [{ label: "Revenue", value: "₹12.6L", change: 14.2 }, { label: "Orders", value: "1,184", change: 9.8 }, { label: "AOV", value: "₹1,064", change: 3.9 }]),
    s("B2C", "Enquiries by week", [310, 342, 365, 401, 429, 482], [{ label: "Enquiries", value: "482", change: 12.4 }, { label: "AI resolved", value: "78%", change: 4.1 }, { label: "Avg reply", value: "38s", change: -22 }]),
    s("B2B", "New retailer leads by week", [9, 11, 8, 14, 12, 17], [{ label: "Leads", value: "67", change: 8.1 }, { label: "Qualified", value: "42", change: 11.0 }, { label: "Won", value: "11", change: 22.2 }]),
    s("Content", "Assets produced by week", [14, 18, 21, 25, 29, 34], [{ label: "Generated", value: "126", change: 31.3 }, { label: "Approval rate", value: "86%", change: 2.4 }, { label: "Avg engagement", value: "6.4%", change: 0.8 }]),
    s("Amazon", "Opportunity score (avg)", [58, 60, 63, 61, 66, 69], [{ label: "Opportunities", value: "18", change: -5.3 }, { label: "Avg score", value: "69", change: 4.5 }, { label: "Price gaps", value: "3", change: 0 }]),
    s("AI Agents", "Agent actions by week", [610, 702, 744, 801, 866, 940], [{ label: "Actions", value: "4,663", change: 15.3 }, { label: "Needs human", value: "9%", change: -1.2 }, { label: "Errors", value: "0.4%", change: -0.3 }]),
    s("Operations", "Tasks completed by week", [21, 26, 24, 33, 31, 38], [{ label: "Tasks done", value: "173", change: 7.6 }, { label: "Overdue", value: String(overdueSample), change: 0 }, { label: "Avg time to close", value: "1.4d", change: -9.1 }]),
  ];
}

export async function getSearchIndex() {
  if (await isLiveOrg()) {
    const [customers, retailers] = [await liveCustomers(), (await readStore()).retailers];
    return [
      ...customers.map((c) => ({ label: c.name, hint: "Customer", href: `/customers/${c.id}` })),
      ...retailers.map((r) => ({ label: r.business, hint: "Retailer", href: `/retailers/${r.id}` })),
      ...(await liveProducts()).map((p) => ({ label: p.name, hint: "Product", href: `/products/${p.id}` })),
    ];
  }
  return [
    ...m.customers.map((c) => ({ label: c.name, hint: "Customer", href: `/customers/${c.id}` })),
    ...m.retailers.map((r) => ({ label: r.business, hint: "Retailer", href: `/retailers/${r.id}` })),
    ...m.products.map((p) => ({ label: p.name, hint: "Product", href: "/products" })),
  ];
}

/* ---------- Agent actions: suggestions queued for a human decision. Demo only: nothing is sent, posted or changed. ---------- */

export type QueueAgent = "b2c" | "b2b" | "amazon";
export type QueueResult =
  | { ok: true; approval: Approval }
  | { ok: false; reason: "not_found" | "already_queued" | "prohibited_claims" | "not_eligible"; error: string };

/** The text is always rebuilt on the server from the sample records; the browser only names the record. */
export async function queueAgentAction(agent: QueueAgent, ref: string): Promise<QueueResult> {
  if (await isLiveOrg()) {
    // B2B (retailers) and B2C (customers and their orders) have real records behind them. Amazon has no live source yet, so it stays refused (never invented).
    if (agent === "amazon") return { ok: false, reason: "not_found", error: "Amazon suggestions are not connected to a data source yet, so nothing can be queued." };
    const r = agent === "b2c" ? await liveQueueB2cFollowUp(ref) : await liveQueueB2bFollowUp(ref);
    if (r.ok) return r;
    return { ok: false, reason: r.reason, error: r.detail?.length ? `${r.error} ${r.detail.join("; ")}` : r.error };
  }
  if (agent !== "amazon") {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(ref)) return { ok: false, reason: "not_found", error: "Record not found." };
    const r = await commitDemoOp({ k: "qa", n: newOpId(), at: nowIso(), ag: agent, rf: ref }); // B2C and B2B drafts are recorded in the visitor's signed cookie
    if (r.ok) return { ok: true, approval: r.approval! };
    if (r.reason === "already_queued") return { ok: false, reason: "already_queued", error: "This is already waiting in Approvals." };
    if (r.reason === "not_found") return { ok: false, reason: "not_found", error: "Record not found." };
    return demoStateProblem(r as Extract<CommitResult, { reason: "demo_full" | "invalid" | "demo_unavailable" }>);
  }
  // Amazon keeps its existing per-instance demo behaviour (it is parked and deliberately untouched).
  const s = await writableStore();
  const key = `${agent}:${ref}`;
  const prior = s.links[key] ? s.approvals.find((a) => a.id === s.links[key]) : undefined;
  if (prior?.status === "pending") return { ok: false, reason: "already_queued", error: "This is already waiting in Approvals." };

  let draft: Pick<Approval, "type" | "title" | "preview"> | null = null;
  let log = "";
  {
    const row = m.amazonRows.find((x) => x.id === ref);
    if (row) { draft = amazonActionFor(row); log = `Proposed: ${row.recommendation} (simulated, nothing changed on Amazon)`; }
  }
  if (!draft) return { ok: false, reason: "not_found", error: "Record not found." };

  const approval: Approval = { id: `a-${crypto.randomUUID().slice(0, 8)}`, ...draft, generatedBy: agent, created: "just now", status: "pending", tone: "rose" };
  s.approvals.unshift(approval);
  s.links[key] = approval.id;
  logActivity(s, { actor: AGENT_NAMES[agent], text: log, agent });
  return { ok: true, approval };
}

/** Live organisations only: B2C opportunities from the saved customers and orders. The sample demo has none (it uses sample conversations). */
export async function getB2cOpportunities() {
  await tick();
  return (await isLiveOrg()) ? liveB2cOpportunities() : [];
}

/** For each "agent:ref" this visitor has queued: the approval and its current decision. */
export async function getActionLinks(): Promise<Record<string, { approvalId: string; status: Approval["status"] }>> {
  if (await isLiveOrg()) return liveActionLinks();
  const s = await readStore();
  const out: Record<string, { approvalId: string; status: Approval["status"] }> = {};
  for (const [key, id] of Object.entries(s.links)) {
    const a = s.approvals.find((x) => x.id === id);
    if (a) out[key] = { approvalId: id, status: a.status };
  }
  return out;
}

/* ---------- B2B Lead Agent: SAMPLE retailer discovery ---------- */

export type DiscoveryRow = DiscoveryCandidate & { score: number; temperature: ReturnType<typeof temperatureFor>; added: boolean; factors: ReturnType<typeof scoreCandidate>["factors"] };

export async function getDiscovery(): Promise<{ note: string; candidates: DiscoveryRow[] }> {
  await tick();
  const s = await readStore();
  const live = await isLiveOrg();
  return {
    note: DISCOVERY_NOTE,
    candidates: (live ? [] : discoveryCandidates).map((c) => {
      const { score, factors } = scoreCandidate(c.signals);
      return { ...c, score, factors, temperature: temperatureFor(score), added: s.retailers.some((r) => r.id === `r-${c.id}`) };
    }),
  };
}

export type AddLeadResult = { ok: true; retailer: Retailer } | { ok: false; reason: "not_found" | "exists"; error: string };

export async function addDiscoveredRetailer(id: string): Promise<AddLeadResult> {
  if (await isLiveOrg()) return { ok: false, reason: "not_found", error: "Discovery candidates are sample data and are not available to a live organisation." };
  const c = discoveryCandidates.find((x) => x.id === id);
  if (!c) return { ok: false, reason: "not_found", error: "Candidate not found." };
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return { ok: false, reason: "not_found", error: "Candidate not found." };
  const r = await commitDemoOp({ k: "dr", n: newOpId(), at: nowIso(), id });
  if (r.ok) return { ok: true, retailer: r.retailer! };
  if (r.reason === "exists") return { ok: false, reason: "exists", error: "Already added to your leads." };
  if (r.reason === "not_found") return { ok: false, reason: "not_found", error: "Candidate not found." };
  return demoStateProblem(r as Extract<CommitResult, { reason: "demo_full" | "invalid" | "demo_unavailable" }>);
}

/* ---------- CRM & Sales Ops + Orchestrator ---------- */

/** A live organisation's recommendations: the existing rules over its own records, plus the B2C enquiry and operational rules (src/lib/orchestrator-recs.ts).
 *  The brief and the suggestion list both build them here, so "Create task" can always find what the brief showed. */
function liveRecommendations(s: Store, enquiries: B2cEnquirySummary | null, awaitingHandoff: number | null, overdueTasks: number | null): Suggestion[] {
  const base = buildSuggestions({ tasks: s.tasks, deals: s.deals, retailers: s.retailers, approvals: s.approvals, amazon: [] });
  const extra = [...b2cRecommendations(enquiries), ...escalationRecommendations(s.tasks), ...operationalRecommendations({ awaitingHandoff, overdueTasks }), ...duplicateLeadRecommendations(s.retailers), ...missingInformationRecommendations(s.retailers)];
  return mergeRecommendations(base, extra, new Set(s.tasks.filter(isPendingTask).map((t) => t.title)));
}

export async function getSuggestions(): Promise<Suggestion[]> {
  const s = await readStore();
  if (await isLiveOrg()) {
    const [enquiries, handoff, overdue] = await Promise.all([getB2cEnquirySummary(), liveHandoffSummary(), getOverdueTaskCount()]);
    return liveRecommendations(s, enquiries, handoff?.awaiting ?? null, overdue);
  }
  return buildSuggestions({ tasks: s.tasks, deals: s.deals, retailers: s.retailers, approvals: s.approvals, amazon: m.amazonRows });
}

/** Turns a suggestion into a task. The suggestion is rebuilt on the server, so the browser only names it. */
export async function createTaskFromSuggestion(key: string): Promise<Task | null> {
  const sug = (await getSuggestions()).find((x) => x.key === key);
  if (!sug) return null;
  return createTask({ title: sug.title, due: sug.due, priority: sug.priority, assignee: "Anika" }, { source: AGENT_NAMES[sug.agent], href: sug.href });
}

export interface OrchestratorBrief {
  agents: { key: AgentKey; name: string; headline: string; pending: number; href: string }[];
  recommendations: Suggestion[];
  feed: Activity[];
  totals: { pending: number; openTasks: number; hotLeads: number };
}

/** One cross-agent summary. It only reads and recommends: every action still goes through a human. */
export async function getOrchestratorBrief(): Promise<OrchestratorBrief> {
  await tick();
  const s = await readStore();
  if (await isLiveOrg()) {
    const opps = await liveB2cOpportunities().then((o) => o.length, () => null); // a failure here must not take the dashboard down
    const logged = await recentActivityCount(7); // null when the activity table is not set up or unreadable
    const handoff = await liveHandoffSummary();  // null when the handoff migration is not applied; the brief only reports it, a person does every handoff
    const amazon = await getAmazonSummary(); // read-only; a failed read is a state, never an exception
    const enquiries = await getB2cEnquirySummary(); // read-only; same
    return liveBrief(s, await liveSocialPosts(), opps, logged, handoff?.awaiting ?? null, amazon, enquiries, await getOverdueTaskCount());
  }
  const pending = (k: AgentKey) => s.approvals.filter((a) => a.status === "pending" && a.generatedBy === k).length;
  const hot = s.retailers.filter((r) => r.temperature === "HOT").length;
  const open = s.tasks.filter((t) => t.status === "open").length;
  const needsHuman = m.conversations.filter((c) => c.status === "needs_human" || c.status === "new").length;
  const top = [...m.amazonRows].sort((a, b) => b.opportunity - a.opportunity)[0];
  const inNegotiation = s.deals.filter((d) => d.stage === "negotiation").length;
  const agents: OrchestratorBrief["agents"] = [
    { key: "b2c", name: AGENT_NAMES.b2c, headline: `${needsHuman} enquiries need a reply or a human`, pending: pending("b2c"), href: "/b2c" },
    { key: "b2b", name: AGENT_NAMES.b2b, headline: `${hot} hot lead${hot === 1 ? "" : "s"}, ${s.retailers.length} retailers tracked`, pending: pending("b2b"), href: "/b2b" },
    { key: "amazon", name: AGENT_NAMES.amazon, headline: `Top opportunity: ${top.product} (score ${top.opportunity})`, pending: pending("amazon"), href: "/amazon" },
    { key: "content", name: AGENT_NAMES.content, headline: `${s.social.length} planned posts, ${pending("content")} awaiting approval`, pending: pending("content"), href: "/content" },
    { key: "crm", name: AGENT_NAMES.crm, headline: `${open} open task${open === 1 ? "" : "s"}, ${inNegotiation} deal${inNegotiation === 1 ? "" : "s"} in negotiation`, pending: pending("crm"), href: "/crm" },
  ];
  return {
    agents,
    recommendations: buildSuggestions({ tasks: s.tasks, deals: s.deals, retailers: s.retailers, approvals: s.approvals, amazon: m.amazonRows }).slice(0, 5),
    feed: s.activity.slice(0, 8),
    totals: { pending: s.approvals.filter((a) => a.status === "pending").length, openTasks: open, hotLeads: hot },
  };
}

/** What the orchestrator can honestly say for a live organisation: approvals and tasks come from the database, and
 *  every other agent says it is not connected yet instead of quoting sample numbers. */
function liveBrief(s: Store, posts: SocialPostView[], b2cOpportunities: number | null, loggedActivities: number | null = null, awaitingHandoff: number | null = null, amazon: AmazonSummary | null = null, enquiries: B2cEnquirySummary | null = null, overdueTasks: number | null = null): OrchestratorBrief {
  const pending = (k: AgentKey) => s.approvals.filter((a) => a.status === "pending" && a.generatedBy === k).length;
  const open = s.tasks.filter(isPendingTask).length; // open or postponed: the same definition the B2B report uses
  const hot = s.retailers.filter(isHotLead).length; // a won or lost retailer is not a lead to chase
  const negotiating = s.deals.filter((d) => d.stage === "negotiation").length;
  const hrefs: Record<AgentKey, string> = { b2c: "/b2c", b2b: "/b2b", amazon: "/amazon", content: "/content", crm: "/crm" };
  const headline = (key: AgentKey) =>
    key === "crm" ? `${open} open task${open === 1 ? "" : "s"}, ${negotiating} deal${negotiating === 1 ? "" : "s"} in negotiation`
    : key === "b2b" ? `${hot} hot lead${hot === 1 ? "" : "s"}, ${s.retailers.length} retailer${s.retailers.length === 1 ? "" : "s"} tracked${loggedActivities === null ? "" : `, ${loggedActivities} interaction${loggedActivities === 1 ? "" : "s"} logged this week`}${awaitingHandoff ? `, ${awaitingHandoff} won lead${awaitingHandoff === 1 ? "" : "s"} awaiting a customer handoff` : ""}`
    : key === "b2c" ? [enquiries === null ? null : b2cEnquiryHeadline(enquiries), b2cOpportunities === null ? "Customer opportunities are unavailable right now" : `${b2cOpportunities} customer follow-up opportunit${b2cOpportunities === 1 ? "y" : "ies"} to review`].filter(Boolean).join(". ")
    : key === "amazon" ? amazonHeadline(amazon)
    : key === "content" ? `${posts.length} planned post${posts.length === 1 ? "" : "s"}, ${pending("content")} awaiting approval`
    : "Not connected to the database yet";
  const agents = (Object.keys(hrefs) as AgentKey[]).map((key) => ({ key, name: AGENT_NAMES[key], href: hrefs[key], pending: pending(key), headline: headline(key) }));
  return {
    agents,
    recommendations: liveRecommendations(s, enquiries, awaitingHandoff, overdueTasks),
    feed: s.activity.slice(0, 8),
    totals: { pending: s.approvals.filter((a) => a.status === "pending").length, openTasks: open, hotLeads: hot },
  };
}

/* ---------- Creating customers and retailers (live organisations only: the demo has no create form) ---------- */

export async function createCustomer(input: CustomerInput, opts?: WriteOptions): Promise<Customer | null> {
  return (await isLiveOrg()) ? liveCreateCustomer(input, opts) : null;
}

/** Edit a customer (live organisations only). null when the customer is not found or in demo mode. */
export async function updateCustomer(id: string, input: CustomerInput, opts?: WriteOptions): Promise<Customer | null> {
  return (await isLiveOrg()) ? liveUpdateCustomer(id, input, opts) : null;
}

/** Edit a retailer's details (live organisations only). Its pipeline stage and score are untouched. */
export async function updateRetailer(id: string, input: RetailerInput): Promise<Retailer | null> {
  return (await isLiveOrg()) ? liveUpdateRetailer(id, input) : null;
}

/** One activity line after a CSV import. */
export async function logImport(resource: string, created: number): Promise<void> {
  if (await isLiveOrg()) await liveImportLog(resource, created);
}

/** Creates the retailer and its first lead in the pipeline. Returns null in demo mode, where the sample data is read-only. */
export async function createRetailer(input: RetailerInput, opts?: WriteOptions & { source?: LeadSource | null }): Promise<Retailer | null> {
  return (await isLiveOrg()) ? liveCreateRetailer(input, opts) : null;
}

/** The pipeline funnel for a live organisation, counted from its real leads (lost leads are not part of the funnel). */
function liveFunnel(deals: Deal[]): DashboardSummary["funnel"] {
  return (["new", "qualified", "contacted", "interested", "negotiation", "won"] as const).map((stage) => ({
    stage, label: STAGE_LABELS[stage], count: deals.filter((d) => d.stage === stage).length,
  }));
}

/* ---------- Creating and editing products (live organisations only: the demo catalogue is read-only) ---------- */

export async function createProduct(input: ProductInput): Promise<Product | null> {
  return (await isLiveOrg()) ? liveCreateProduct(input) : null;
}

export async function updateProduct(id: string, input: ProductInput): Promise<Product | null> {
  return (await isLiveOrg()) ? liveUpdateProduct(id, input) : null;
}

/** Delete a product (live organisations only). null in demo mode, false when it is not found in this organisation. */
export async function deleteProduct(id: string): Promise<boolean | null> {
  return (await isLiveOrg()) ? liveDeleteProduct(id) : null;
}

/* ---------- Orders. The demo has no sample orders, so it reads empty and cannot write. ---------- */

export async function getOrders(): Promise<Order[]> { await tick(); return (await isLiveOrg()) ? liveOrders() : []; }
export async function getOrder(id: string): Promise<Order | null> { await tick(); return (await isLiveOrg()) ? liveOrder(id) : null; }
export async function createOrder(input: OrderInput, opts?: WriteOptions): Promise<Order | null> { return (await isLiveOrg()) ? liveCreateOrder(input, opts) : null; }
export async function updateOrderStatus(id: string, status: OrderStatus): Promise<Order | null> { return (await isLiveOrg()) ? liveUpdateOrderStatus(id, status) : null; }

/** Won leads this customer was handed off from (live organisations only). */
export async function getCustomerHandoffs(customerId: string) {
  return (await isLiveOrg()) ? liveHandoffsForCustomer(customerId) : [];
}
/** Won leads by handoff state (live organisations only); null when unknown. */
export async function getHandoffSummary() {
  return (await isLiveOrg()) ? liveHandoffSummary() : null;
}
