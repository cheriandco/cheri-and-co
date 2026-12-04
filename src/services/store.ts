/** DEMO ONLY. The sample data plus the visitor's own demo actions. Never used for a live organisation.
 *
 *  Every visitor gets a random id in a cookie (no personal data, no account). Their changes are kept as a short signed list of actions in a second cookie
 *  (src/lib/demo-cookie.ts) and replayed over a fresh copy of the sample data (src/lib/demo-ops.ts), so every serverless instance shows the same state and
 *  nothing is shared between visitors. The in-memory copy below is only a per-instance cache: it holds the paths that are not action-based yet
 *  (Content & Marketing and Amazon writes), and it is never the source of truth for approvals, tasks, pipeline moves, queued drafts or discovered leads. */
import { cookies } from "next/headers";
import { isLive, requireAccess } from "@/lib/auth/access";
import { loadLiveStore } from "./live";
import { activities, approvals, deals, retailers, sampleTasks } from "@/mocks/data";
import { socialPosts } from "@/mocks/social-samples";
import { applyDemoOp, parseOp, type DemoOp, type Outcome } from "@/lib/demo-ops";
import { cookieOptions, decodeOps, encodeOps, MAX_OPS, OPS_COOKIE, signingAvailable, TTL_SECONDS, VISITOR_COOKIE } from "@/lib/demo-cookie";
import type { Activity, Approval, AuditEntry, Deal, Retailer, Task } from "@/types";
import type { SocialPost } from "@/types/social";

export interface Store {
  approvals: Approval[];
  tasks: Task[];
  deals: Deal[];
  audit: AuditEntry[];
  social: SocialPost[];
  retailers: Retailer[];
  /** Newest first. Agent and human actions in this visitor's demo session. */
  activity: Activity[];
  /** "agent:ref" -> approval id, so a suggestion shows its status instead of a second button. */
  links: Record<string, string>;
}

const seed = (): Store => ({
  approvals: structuredClone(approvals),
  tasks: sampleTasks(),
  deals: structuredClone(deals),
  audit: [],
  social: structuredClone(socialPosts),
  retailers: structuredClone(retailers),
  activity: structuredClone(activities),
  links: {},
});

const COOKIE = VISITOR_COOKIE;
const TTL_MS = TTL_SECONDS * 1000;
const MAX_VISITORS = 300;
const ID_PATTERN = /^[0-9a-f-]{36}$/;

const g = globalThis as unknown as {
  __imiStore?: Store;
  __demoVisitors?: Map<string, { store: Store; touched: number }>;
};

/** The untouched sample data. Served to visitors who have not changed anything, and never modified while the app
 *  serves requests. (Unit tests run outside a request and use it directly as their working copy.) */
export const store: Store = (g.__imiStore ??= seed());
const visitors = (g.__demoVisitors ??= new Map());

/** Which actions each store copy already contains, so replaying the list over a cached copy applies only what is new. */
const applied = new WeakMap<Store, Set<string>>();
function replay(s: Store, ops: DemoOp[]): Store {
  const done = applied.get(s) ?? applied.set(s, new Set()).get(s)!;
  for (const op of ops) {
    if (done.has(op.n)) continue;
    applyDemoOp(s, op); // a refusal on replay (for example a record only a legacy path created on another instance) is skipped, never an error
    done.add(op.n);
  }
  return s;
}

function prune(now: number) {
  for (const [id, v] of visitors) if (now - v.touched > TTL_MS) visitors.delete(id);
  while (visitors.size >= MAX_VISITORS) {
    const oldest = visitors.keys().next().value;
    if (oldest === undefined) break;
    visitors.delete(oldest);
  }
}

type Jar = Awaited<ReturnType<typeof cookies>>;
const visitorIdOf = (jar: Jar): string | null => { const v = jar.get(COOKIE)?.value; return v && ID_PATTERN.test(v) ? v : null; };
const opsOf = (jar: Jar, id: string | null): DemoOp[] => (id ? decodeOps(jar.get(OPS_COOKIE)?.value, id, Date.now()) : []);

/** What the current visitor should see: the sample data with their own actions applied. */
export async function readStore(): Promise<Store> {
  const user = await requireAccess("data:read"); // data-layer check: a page that skipped the layout or proxy still cannot read
  if (isLive(user)) return loadLiveStore(); // a live organisation reads its own database rows, never the sample data
  try {
    const jar = await cookies();
    const id = visitorIdOf(jar);
    const ops = opsOf(jar, id);
    const mine = id ? visitors.get(id) : undefined;
    if (mine) { mine.touched = Date.now(); return replay(mine.store, ops); }
    if (ops.length) return replay(seed(), ops); // another instance's actions: rebuilt here, not cached
  } catch { /* no request context (unit tests): fall through to the default copy */ }
  return store;
}

/** The current visitor's private cached copy, for the paths that are not action-based. Never returns the shared sample data while serving a request. */
export async function writableStore(): Promise<Store> {
  const user = await requireAccess("data:read"); // who may change what is decided per route (deny); this blocks anonymous access
  // The sample store is a demo toy. A live organisation's writes go to the database through ./live, never here.
  if (isLive(user)) throw new Error("This action is not connected to the database yet");
  let jar: Jar;
  try {
    jar = await cookies();
  } catch {
    if (process.env.NODE_ENV === "test") return store;
    throw new Error("Demo changes need a request context");
  }
  const now = Date.now();
  const existing = visitorIdOf(jar);
  const id = existing ?? crypto.randomUUID();
  let mine = visitors.get(id);
  if (!mine) { prune(now); mine = { store: seed(), touched: now }; }
  mine.touched = now;
  visitors.delete(id); // re-insert so the oldest entry is the least recently used
  visitors.set(id, mine);
  replay(mine.store, opsOf(jar, existing));
  jar.set(COOKIE, id, cookieOptions());
  return mine.store;
}

export type CommitResult = Outcome | { ok: false; reason: "demo_full" | "invalid" | "demo_unavailable" };

/** Applies one demo action for the current visitor and records it in their signed cookie. The action is validated first (it carries browser-supplied text), the
 *  size limit is checked before anything changes, and an action that changes nothing (a repeated approval, an identical task) is not recorded. */
export async function commitDemoOp(op: DemoOp): Promise<CommitResult> {
  const user = await requireAccess("data:read");
  if (isLive(user)) throw new Error("This action is not connected to the database yet"); // demo actions never touch a live organisation
  if (!parseOp(op)) return { ok: false, reason: "invalid" };
  if (!signingAvailable()) return { ok: false, reason: "demo_unavailable" }; // production without DEMO_COOKIE_SECRET: nothing is applied, signed or stored
  let jar: Jar;
  try {
    jar = await cookies();
  } catch {
    if (process.env.NODE_ENV === "test") return applyDemoOp(store, op); // unit tests outside a request work on the shared test copy
    throw new Error("Demo changes need a request context");
  }
  const now = Date.now();
  const existing = visitorIdOf(jar);
  const id = existing ?? crypto.randomUUID();
  const ops = opsOf(jar, existing);
  if (ops.length >= MAX_OPS) return { ok: false, reason: "demo_full" };
  const value = encodeOps([...ops, op], id, now);
  if (value === null) return { ok: false, reason: "demo_full" };

  let mine = visitors.get(id);
  if (!mine) { prune(now); mine = { store: seed(), touched: now }; }
  mine.touched = now;
  visitors.delete(id);
  visitors.set(id, mine);
  const outcome = applyDemoOp(replay(mine.store, ops), op);
  if (outcome.ok && outcome.changed) {
    applied.get(mine.store)!.add(op.n);
    jar.set(OPS_COOKIE, value, cookieOptions());
  }
  jar.set(COOKIE, id, cookieOptions()); // last, so the visitor cookie is always refreshed
  return outcome;
}

/** Forgets this visitor's demo changes: both cookies are expired and this instance's cached copy is dropped. Other instances' caches are keyed by the old id,
 *  which the browser no longer sends. Does nothing for a live organisation. */
export async function resetDemo(): Promise<boolean> {
  const user = await requireAccess("data:read");
  if (isLive(user)) return false;
  let jar: Jar;
  try { jar = await cookies(); } catch { return false; }
  const id = visitorIdOf(jar);
  if (id) visitors.delete(id);
  const gone = { ...cookieOptions(), maxAge: 0 };
  jar.set(OPS_COOKIE, "", gone);
  jar.set(COOKIE, "", gone);
  return true;
}
