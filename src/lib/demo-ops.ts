/** Demo state as a short list of actions replayed over the sample data. Pure: no cookies, no clock, no network.
 *
 *  A demo visitor's changes are kept in a signed cookie (src/lib/demo-cookie.ts) as the list of actions they took. Any server instance rebuilds the same view by
 *  applying the list, in order, to a fresh copy of the sample data. Every action carries its own id (`n`) and time (`at`), and every id it creates is derived from
 *  that id, so applying the same list always produces the same records. That is what keeps approvals and tasks consistent across serverless instances.
 *
 *  Every action is strictly validated (unknown keys, wrong types, over-long text and malformed ids are all refused) because the list comes back from a browser.
 *  Only the Content & Marketing and Amazon paths are deliberately not here; they keep their existing behaviour. */
import type { Store } from "@/services/store";
import type { Approval, Deal, PipelineStage, Priority, Retailer, Task } from "@/types";
import { findProhibitedClaims } from "@/lib/content-agent/claims";
import { MAX_PREVIEW_LENGTH } from "@/lib/content-agent/render";
import { AGENT_NAMES } from "@/lib/agents";
import { followUpEmail, scoreCandidate, suggestedReplyFor, temperatureFor } from "@/lib/agent-logic";
import { conversations } from "@/mocks/data";
import { discoveryCandidates } from "@/mocks/agent-samples";

export type DemoOp =
  | { k: "tc"; n: string; at: string; ti: string; du: string; pr: Priority; as: string; so: string; hr: string }
  | { k: "tu"; n: string; at: string; id: string; st?: Task["status"]; du?: string; as?: string }
  | { k: "ad"; n: string; at: string; id: string; ac: "approve" | "reject" | "edit"; nt?: string; ti?: string; pv?: string }
  | { k: "dm"; n: string; at: string; id: string; st: PipelineStage }
  | { k: "qa"; n: string; at: string; ag: "b2c" | "b2b"; rf: string }
  | { k: "dr"; n: string; at: string; id: string };

export type DemoOpKind = DemoOp["k"];

export type Outcome =
  | { ok: true; changed: boolean; task?: Task; approval?: Approval; deal?: Deal; retailer?: Retailer }
  | { ok: false; reason: "not_found" | "not_pending" | "prohibited_claims" | "already_queued" | "exists" | "invalid"; detail?: string[] };

/* ---------- strict validation ---------- */

const OP_ID = /^[0-9a-f]{12}$/;
const REF = /^[A-Za-z0-9_-]{1,40}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const PRIORITIES = new Set(["high", "medium", "low"]);
const STATUSES = new Set(["open", "done", "postponed"]);
const STAGES = new Set(["new", "qualified", "contacted", "interested", "negotiation", "won", "lost"]);
const ACTIONS = new Set(["approve", "reject", "edit"]);
const KEYS: Record<DemoOpKind, readonly string[]> = {
  tc: ["k", "n", "at", "ti", "du", "pr", "as", "so", "hr"],
  tu: ["k", "n", "at", "id", "st", "du", "as"],
  ad: ["k", "n", "at", "id", "ac", "nt", "ti", "pv"],
  dm: ["k", "n", "at", "id", "st"],
  qa: ["k", "n", "at", "ag", "rf"],
  dr: ["k", "n", "at", "id"],
};
/** Required keys; the rest are optional. */
const REQUIRED: Record<DemoOpKind, readonly string[]> = {
  tc: ["k", "n", "at", "ti", "du", "pr", "as", "so", "hr"],
  tu: ["k", "n", "at", "id"],
  ad: ["k", "n", "at", "id", "ac"],
  dm: ["k", "n", "at", "id", "st"],
  qa: ["k", "n", "at", "ag", "rf"],
  dr: ["k", "n", "at", "id"],
};

const text = (v: unknown, max: number, min = 0): v is string => typeof v === "string" && v.length >= min && v.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v);
const safeHref = (v: unknown): v is string => text(v, 120, 1) && v.startsWith("/") && !v.startsWith("//") && !/[\\\s]/.test(v);

/** Returns the action when it is exactly one of the known shapes, otherwise null. Never throws. */
export function parseOp(raw: unknown): DemoOp | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const k = o.k;
  if (typeof k !== "string" || !(k in KEYS)) return null;
  const kind = k as DemoOpKind;
  for (const key of Object.keys(o)) if (!KEYS[kind].includes(key)) return null; // unknown key
  for (const key of REQUIRED[kind]) if (o[key] === undefined) return null;
  if (typeof o.n !== "string" || !OP_ID.test(o.n)) return null;
  if (typeof o.at !== "string" || !ISO.test(o.at) || Number.isNaN(Date.parse(o.at))) return null;
  switch (kind) {
    case "tc":
      if (!text(o.ti, 200, 1) || !text(o.du, 60, 1) || !PRIORITIES.has(o.pr as string) || !text(o.as, 60, 1) || !text(o.so, 60, 1) || !safeHref(o.hr)) return null;
      break;
    case "tu":
      if (!REF.test(String(o.id))) return null;
      if (o.st !== undefined && !STATUSES.has(o.st as string)) return null;
      if (o.du !== undefined && !text(o.du, 60, 1)) return null;
      if (o.as !== undefined && !text(o.as, 60, 1)) return null;
      if (o.st === undefined && o.du === undefined && o.as === undefined) return null; // nothing to change
      break;
    case "ad":
      if (!REF.test(String(o.id)) || !ACTIONS.has(o.ac as string)) return null;
      if (o.nt !== undefined && !text(o.nt, 500)) return null;
      if (o.ti !== undefined && !text(o.ti, 200, 1)) return null;
      if (o.pv !== undefined && !text(o.pv, MAX_PREVIEW_LENGTH, 1)) return null;
      if (o.ac === "edit" && o.ti === undefined && o.pv === undefined) return null;
      if (o.ac !== "edit" && (o.ti !== undefined || o.pv !== undefined)) return null;
      break;
    case "dm":
      if (!REF.test(String(o.id)) || !STAGES.has(o.st as string)) return null;
      break;
    case "qa":
      if ((o.ag !== "b2c" && o.ag !== "b2b") || !REF.test(String(o.rf))) return null;
      break;
    case "dr":
      if (!REF.test(String(o.id))) return null;
      break;
  }
  return o as unknown as DemoOp;
}

/** A whole list: every entry must be valid and ids must not repeat, otherwise the list is refused as a whole. */
export function parseOps(raw: unknown, max = 80): DemoOp[] | null {
  if (!Array.isArray(raw) || raw.length > max) return null;
  const out: DemoOp[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const op = parseOp(r);
    if (!op || seen.has(op.n)) return null;
    seen.add(op.n);
    out.push(op);
  }
  return out;
}

/** A fresh action id: 12 hex characters. */
export const newOpId = (): string => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

/* ---------- reducers ---------- */

function logActivity(s: Store, id: string, entry: { actor: string; text: string; agent?: Approval["generatedBy"]; ref?: string }) {
  s.activity.unshift({ id: `ac-${id}`, at: "Just now", ...entry });
  if (s.activity.length > 200) s.activity.length = 200;
}

/** Every demo decision is attributed to the sample founder. The signed-in user's own name or email is never put in the cookie. */
const DEMO_ACTOR = "Anika";

const PENDING = new Set<Task["status"]>(["open", "postponed"]);

/** Applies one action to a store. Safe to call twice with the same action: the second call changes nothing. */
export function applyDemoOp(s: Store, op: DemoOp): Outcome {
  switch (op.k) {
    case "tc": {
      const existing = s.tasks.find((t) => PENDING.has(t.status) && t.title === op.ti && t.source === op.so);
      if (existing) return { ok: true, changed: false, task: existing }; // the same pending task is never created twice (a double click or a retry)
      const task: Task = { id: `t-${op.n}`, title: op.ti, source: op.so, due: op.du, priority: op.pr, assignee: op.as, status: "open", href: op.hr };
      s.tasks.unshift(task);
      logActivity(s, op.n, { actor: "Anika", text: `Created task: ${task.title}`, agent: "crm" });
      return { ok: true, changed: true, task };
    }
    case "tu": {
      const t = s.tasks.find((x) => x.id === op.id);
      if (!t) return { ok: false, reason: "not_found" };
      const before = JSON.stringify(t);
      if (op.st !== undefined) t.status = op.st;
      if (op.du !== undefined) t.due = op.du;
      if (op.as !== undefined) t.assignee = op.as;
      if (op.st === "postponed" && before !== JSON.stringify(t)) t.dueAt = new Date((t.dueAt ? Date.parse(t.dueAt) : Date.parse(op.at)) + 86_400_000).toISOString(); // a postponed task is no longer overdue
      return { ok: true, changed: before !== JSON.stringify(t), task: t };
    }
    case "ad": {
      const a = s.approvals.find((x) => x.id === op.id);
      if (!a) return { ok: false, reason: "not_found" };
      const target = op.ac === "approve" ? "approved" : op.ac === "reject" ? "rejected" : null;
      if (target && a.status === target) return { ok: true, changed: false, approval: a }; // repeating the same decision is a success that changes nothing
      if (a.status !== "pending") return { ok: false, reason: "not_pending" };
      if (op.ac === "approve" && (a.meta?.kind === "content_draft" || a.meta?.kind === "b2b_followup" || a.meta?.kind === "b2c_followup" || a.meta?.kind === "b2c_reply")) {
        const violations = findProhibitedClaims(a.preview, a.meta.allowedClaims);
        if (violations.length) return { ok: false, reason: "prohibited_claims", detail: violations.map((v) => `${v.label}: "${v.match}"`) };
      }
      if (op.ac === "edit") {
        const same = (op.ti === undefined || op.ti === a.title) && (op.pv === undefined || op.pv === a.preview);
        if (same) return { ok: true, changed: false, approval: a };
        if (op.ti !== undefined) a.title = op.ti;
        if (op.pv !== undefined) a.preview = op.pv;
      } else {
        a.status = target!;
      }
      s.audit.push({ id: `au-${op.n}`, approvalId: a.id, action: op.ac, actor: DEMO_ACTOR, at: op.at, ...(op.nt ? { note: op.nt } : {}) });
      logActivity(s, op.n, { actor: DEMO_ACTOR, text: `${op.ac === "approve" ? "Approved (demo)" : op.ac === "reject" ? "Rejected (demo)" : "Edited"}: ${a.title}`, agent: a.generatedBy });
      return { ok: true, changed: true, approval: a };
    }
    case "dm": {
      const d = s.deals.find((x) => x.id === op.id);
      if (!d) return { ok: false, reason: "not_found" };
      const r = s.retailers.find((x) => x.id === d.retailerId);
      if (d.stage === op.st) return { ok: true, changed: false, deal: d };
      d.stage = op.st;
      d.updated = "just now";
      logActivity(s, op.n, { actor: "Anika", text: `Moved ${d.business} to ${op.st}`, agent: "crm", ref: d.retailerId });
      if (r) { r.stage = op.st; r.lastActivity = "just now"; }
      return { ok: true, changed: true, deal: d };
    }
    case "qa": {
      const key = `${op.ag}:${op.rf}`;
      const prior = s.links[key] ? s.approvals.find((a) => a.id === s.links[key]) : undefined;
      if (prior?.status === "pending") return { ok: false, reason: "already_queued" };
      let draft: Pick<Approval, "type" | "title" | "preview"> | null = null;
      let log = "";
      if (op.ag === "b2c") {
        const c = conversations.find((x) => x.id === op.rf);
        if (c) { draft = { type: "Instagram reply", title: `SAMPLE · Reply to ${c.customer}`, preview: suggestedReplyFor(c) }; log = `Drafted a reply to ${c.customer} (simulated, not sent)`; }
      } else {
        const r = s.retailers.find((x) => x.id === op.rf);
        if (r) { draft = { type: "B2B outreach", title: `SAMPLE · Follow-up email — ${r.business}`, preview: followUpEmail(r) }; log = `Drafted a follow-up email for ${r.business} (simulated, not sent)`; }
      }
      if (!draft) return { ok: false, reason: "not_found" };
      const approval: Approval = { id: `a-${op.n}`, ...draft, generatedBy: op.ag, created: "just now", status: "pending", tone: "rose" };
      s.approvals.unshift(approval);
      s.links[key] = approval.id;
      logActivity(s, op.n, { actor: AGENT_NAMES[op.ag], text: log, agent: op.ag, ref: op.ag === "b2b" ? op.rf : undefined });
      return { ok: true, changed: true, approval };
    }
    case "dr": {
      const c = discoveryCandidates.find((x) => x.id === op.id);
      if (!c) return { ok: false, reason: "not_found" };
      if (s.retailers.some((r) => r.id === `r-${c.id}`)) return { ok: false, reason: "exists" };
      const { score } = scoreCandidate(c.signals);
      const stage: PipelineStage = score >= 75 ? "qualified" : "new";
      const retailer: Retailer = {
        id: `r-${c.id}`, business: c.business, location: c.location, category: c.category, score, temperature: temperatureFor(score),
        status: stage === "qualified" ? "Qualified" : "New", lastActivity: "just now", contact: c.contact, email: "Not collected (sample)", phone: "Not collected (sample)",
        instagram: c.instagram || "Not found", website: c.website || "Not found", mapsUrl: "https://maps.google.com",
        qualification: "Added from the SAMPLE discovery list. Fit score comes from the rule-based factors shown on this page.", stage,
      };
      s.retailers.unshift(retailer);
      s.deals.unshift({ id: `d-${retailer.id}`, retailerId: retailer.id, business: retailer.business, location: retailer.location, stage, score, owner: "Anika", updated: "just now" });
      logActivity(s, op.n, { actor: AGENT_NAMES.b2b, text: `Qualified ${retailer.business} (score ${score}) from the sample discovery list`, agent: "b2b", ref: retailer.id });
      return { ok: true, changed: true, retailer };
    }
  }
}
