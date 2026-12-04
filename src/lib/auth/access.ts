/** Authorization decisions. Every protected read or write passes through `requireAccess`, in addition to the proxy.
 *  In demo mode it allows everything (the public sample demo); in required mode it fails closed. */
import { NextResponse } from "next/server";
import { authRequired } from "./mode";
import { can, type Permission } from "./roles";
import { getAuthUser, type AuthUser } from "./session";

export class AuthError extends Error {
  constructor(readonly status: 401 | 403, message: string) {
    super(message);
    this.name = "AuthError";
  }
}

/** A write that clashes with an existing record (for example a duplicate SKU). Becomes a 409. */
export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

/** A feature that is switched off because it is not configured (for example the demo's cookie secret in production). Becomes a 503. */
export class ServiceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServiceUnavailableError";
  }
}

/** Turns an error thrown by the data layer into the right HTTP response (403 when Row Level Security refused, 409 on a clash).
 *  Anything else is rethrown so it is not hidden. */
export function errorResponse(e: unknown): NextResponse {
  if (e instanceof AuthError) return NextResponse.json({ error: e.message }, { status: e.status, headers: { "Cache-Control": "no-store" } });
  if (e instanceof ServiceUnavailableError) return NextResponse.json({ error: e.message }, { status: 503, headers: { "Cache-Control": "no-store" } });
  if (e instanceof ConflictError) return NextResponse.json({ error: e.message }, { status: 409, headers: { "Cache-Control": "no-store" } });
  throw e;
}

/** Throws AuthError unless the caller is signed in, holds the permission, and belongs to an organisation. */
export async function requireAccess(permission: Permission): Promise<AuthUser> {
  const user = await getAuthUser();
  if (!user) throw new AuthError(401, "Authentication required");
  if (!can(user.role, permission) || !user.orgId) throw new AuthError(403, "You do not have permission to do this");
  return user;
}

/** A "live" organisation is a real one (not flagged is_demo) in sign-in mode. Its data comes from the database and it
 *  must never see the built-in sample data. Demo organisations and the public demo use the sample data instead. */
export const isLive = (user: AuthUser | null): boolean =>
  authRequired() && !!user && !!user.role && !!user.orgId && !user.isDemoOrg;

export async function isLiveOrg(): Promise<boolean> { return isLive(await getAuthUser()); }

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Browser writes must come from this site and be JSON. With SameSite cookies this blocks cross-site form posts. */
export function csrfProblem(req: Request): string | null {
  if (SAFE_METHODS.has(req.method)) return null;
  const origin = req.headers.get("origin");
  if (!origin) return null; // browsers always send Origin on writes, so this is not a browser acting on cookies
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
  let originHost = "";
  try { originHost = new URL(origin).host; } catch { /* malformed, e.g. "null" */ }
  if (originHost !== host) return "Cross-site request blocked";
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return "Content-Type must be application/json";
  return null;
}

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** First line of every API handler: `const denied = await deny("data:read", req); if (denied) return denied;`
 *  Returns a ready-made 401/403 response, or null when the caller may proceed. */
export async function deny(permission: Permission, req?: Request): Promise<NextResponse | null> {
  try {
    await requireAccess(permission); // 401 before anything about the request is examined
  } catch (e) {
    if (e instanceof AuthError) return NextResponse.json({ error: e.message }, { status: e.status, headers: NO_STORE });
    throw e;
  }
  const problem = authRequired() && req ? csrfProblem(req) : null;
  return problem ? NextResponse.json({ error: problem }, { status: 403, headers: NO_STORE }) : null;
}

/** For a handler that writes more than one kind of record: the caller needs every one of the permissions. Returns the first refusal, or null. */
export async function denyAll(permissions: readonly Permission[], req?: Request): Promise<NextResponse | null> {
  for (const p of permissions) {
    const denied = await deny(p, req);
    if (denied) return denied;
  }
  return null;
}

/** Audit actor: the server-verified identity, never a value from the request. */
export const actorOf = (user: AuthUser): string => user.email || user.id;

/** Who is acting, for audit entries. Demo visitors are all shown as the sample founder, "Anika". */
export async function currentActor(): Promise<string> {
  const user = await getAuthUser();
  return !authRequired() || !user ? "Anika" : actorOf(user);
}
