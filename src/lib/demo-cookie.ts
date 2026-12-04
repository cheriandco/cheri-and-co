/** The signed demo-state cookie. Server only (it uses node:crypto and node:zlib). Pure apart from reading the environment for the signing key.
 *
 *  The cookie holds the visitor's list of demo actions (src/lib/demo-ops.ts) and nothing else: no name, no email, no token, no key. It is
 *   - signed with HMAC-SHA256 over the visitor id and the payload, so it cannot be edited, and cannot be copied to another visitor;
 *   - bounded: at most MAX_OPS actions and MAX_VALUE characters, so it always fits in a browser cookie;
 *   - short-lived: the expiry is inside the signed payload (and the cookie's own Max-Age), and every write extends it;
 *   - parsed strictly: a bad signature, a bad shape, an expired payload or an oversized or malformed one is treated as "no state", never as an error. */
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { parseOps, type DemoOp } from "./demo-ops";

export const OPS_COOKIE = "cheri_demo_ops";
export const VISITOR_COOKIE = "cheri_demo_visitor";
export const TTL_SECONDS = 2 * 60 * 60;
export const MAX_OPS = 60;
/** A browser keeps about 4096 bytes per cookie including its name and attributes; stay well under. */
export const MAX_VALUE = 3600;
const MAX_INFLATED = 48 * 1024;
const VERSION = "v1";

export type SigningStrength = "configured" | "local-only";

/** A production secret must be at least this long (32 random characters or more). A shorter or missing one is treated as not configured. */
export const MIN_SECRET_LENGTH = 32;

/** The signing key. In production it comes from `DEMO_COOKIE_SECRET` and nowhere else: if it is missing or too short there is NO key, and demo actions are
 *  refused (the demo then shows the untouched sample data, and nothing is signed, stored or trusted). Outside production (development and tests) a fixed
 *  local-only key is used when the variable is not set, so local work needs no setup; that key is public in the source and is never used in production. */
function keyMaterial(): { key: Buffer; strength: SigningStrength } | null {
  const configured = process.env.DEMO_COOKIE_SECRET;
  if (configured && configured.length >= MIN_SECRET_LENGTH) return { key: Buffer.from(configured), strength: "configured" };
  if (process.env.NODE_ENV !== "production") return { key: Buffer.from(hkdfSync("sha256", "cheri-demo-local-only", "cheri-demo-cookie", "signing-key-v1", 32)), strength: "local-only" };
  return null;
}

/** True when a signing key exists, so demo actions can be stored. False in production without a valid `DEMO_COOKIE_SECRET`. */
export const signingAvailable = (): boolean => keyMaterial() !== null;
export const signingStrength = (): SigningStrength | null => keyMaterial()?.strength ?? null;

const b64 = (b: Buffer) => b.toString("base64url");

function sign(visitorId: string, payload: string): string {
  const k = keyMaterial();
  if (!k) throw new Error("Demo signing key is not configured"); // callers check signingAvailable() first; this makes a missed check fail instead of signing with nothing
  return b64(createHmac("sha256", k.key).update(`cheri-demo.${VERSION}|${visitorId}|${payload}`).digest());
}

/** The cookie value for a list of actions, or null when the list is too long or too large to store. */
export function encodeOps(ops: DemoOp[], visitorId: string, nowMs: number): string | null {
  if (ops.length > MAX_OPS || !signingAvailable()) return null;
  const payload = b64(deflateRawSync(Buffer.from(JSON.stringify({ v: 1, e: nowMs + TTL_SECONDS * 1000, o: ops }))));
  const value = `${payload}.${sign(visitorId, payload)}`;
  return value.length <= MAX_VALUE ? value : null;
}

/** The actions in a cookie value, or [] when it is missing, forged, for another visitor, expired, oversized or malformed. */
export function decodeOps(value: string | undefined, visitorId: string, nowMs: number): DemoOp[] {
  if (!value || value.length > MAX_VALUE || !signingAvailable()) return []; // no key means nothing can be verified, so nothing is trusted
  const dot = value.lastIndexOf(".");
  if (dot < 1) return [];
  const payload = value.slice(0, dot), sig = value.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]+$/.test(sig)) return [];
  const want = Buffer.from(sign(visitorId, payload)), got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return [];
  try {
    const body = JSON.parse(inflateRawSync(Buffer.from(payload, "base64url"), { maxOutputLength: MAX_INFLATED }).toString("utf8")) as { v?: unknown; e?: unknown; o?: unknown };
    if (body.v !== 1 || typeof body.e !== "number" || body.e < nowMs) return [];
    return parseOps(body.o, MAX_OPS) ?? [];
  } catch {
    return [];
  }
}

/** Cookie attributes. Secure outside local development, HttpOnly always (the page never reads it), SameSite=Lax: it is sent on the visitor's own navigation and
 *  same-site requests but not on cross-site POSTs. Strict would also drop it when someone arrives from a link and show them an unchanged demo. */
export const cookieOptions = () => ({ httpOnly: true, sameSite: "lax" as const, secure: process.env.NODE_ENV === "production", path: "/", maxAge: TTL_SECONDS });
