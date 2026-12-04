/** The one definition of "is this the same customer?" in TypeScript. It mirrors the database functions in supabase/migrations/20261121000000_customer_identity.sql
 *  (`private.norm_email`, `norm_handle`, `norm_phone`, `phone_possible`); tests/customer-identity-db.test.ts runs the same table of values through both and fails if they differ.
 *  Pure: no database, no network.
 *
 *  Matching uses normalised values only. What a person typed is stored as typed (trimmed); nothing here rewrites a record.
 *
 *  Phone policy (decided with the owner):
 *   - both numbers have an explicit country code (a leading "+" or "00"): the same customer only when every digit is equal;
 *   - neither has one: the same customer when the last 10 digits are equal and both have at least 10 digits (shorter numbers need every digit equal);
 *   - only one has one: never matched automatically; it is a POSSIBLE match for a person to review;
 *   - invalid, junk, repeated-digit and implausible-length numbers have no key and never match. */

export type ContactKind = "email" | "instagram" | "phone";

const NOT_RECORDED = "not recorded";
const ASCENDING = "01234567890123456789";

export const normEmail = (v: string | null | undefined): string | null => {
  const x = (v ?? "").trim().toLowerCase();
  return x && x !== NOT_RECORDED && /^[^@\s]+@[^@\s]+$/.test(x) ? x : null;
};

export const normHandle = (v: string | null | undefined): string | null => {
  const x = (v ?? "").trim().replace(/^@+/, "").toLowerCase();
  return x && x !== NOT_RECORDED ? x : null;
};

export interface PhoneInfo {
  /** The digits after any leading "00" is removed; null when the number is invalid or junk. */
  digits: string;
  /** A leading "+" or "00": the caller gave a country code. */
  explicit: boolean;
  /** The comparison key: `x<all digits>` when explicit, else `n<last 10 digits>` (or `n<all digits>` under 10). Equal keys are a match. */
  key: string;
  /** The last 10 digits, or null for a number shorter than 10 digits. Used only for possible matches. */
  tail: string | null;
}

export function phoneInfo(v: string | null | undefined): PhoneInfo | null {
  const raw = (v ?? "").trim();
  if (!raw || raw.toLowerCase() === NOT_RECORDED) return null;
  const explicit = /^[\s().-]*(\+|00)/.test(raw);
  let d = raw.replace(/\D/g, "");
  if (/^[\s().-]*00/.test(raw) && !/^[\s().-]*\+/.test(raw)) d = d.slice(2);
  if (d.length < 7 || d.length > 15) return null;
  if (new Set(d).size <= 2) return null; // 0000000000, 1212121212 and the like
  if (ASCENDING.includes(d)) return null; // 1234567890
  const tail = d.length >= 10 ? d.slice(-10) : null;
  return { digits: d, explicit, key: explicit ? `x${d}` : `n${tail ?? d}`, tail };
}

/** Strong match: the same customer. Weak: a person should look. */
export type PhoneMatch = "strong" | "possible" | "none";

export function comparePhones(a: string | null | undefined, b: string | null | undefined): PhoneMatch {
  const x = phoneInfo(a), y = phoneInfo(b);
  if (!x || !y) return "none";
  if (x.key === y.key) return "strong";
  if (x.explicit !== y.explicit && x.tail !== null && x.tail === y.tail) return "possible";
  return "none";
}

export interface ContactInput { email?: string | null; phone?: string | null; instagram?: string | null }

/** The strong keys of one customer (the values the database compares). A kind with no usable value is absent. */
export function identityKeys(c: ContactInput): Partial<Record<ContactKind, string>> {
  const out: Partial<Record<ContactKind, string>> = {};
  const e = normEmail(c.email); if (e) out.email = e;
  const i = normHandle(c.instagram); if (i) out.instagram = i;
  const p = phoneInfo(c.phone); if (p) out.phone = p.key;
  return out;
}

export interface IdentityMatch { strong: ContactKind[]; possible: ContactKind[] }

/** How two records relate. `strong` lists the details they share; `possible` is only ever ["phone"] (country code on one side only). */
export function compareCustomers(a: ContactInput, b: ContactInput): IdentityMatch {
  const ka = identityKeys(a), kb = identityKeys(b);
  const strong = (["email", "instagram", "phone"] as const).filter((k) => ka[k] !== undefined && ka[k] === kb[k]);
  const possible: ContactKind[] = !strong.includes("phone") && comparePhones(a.phone, b.phone) === "possible" ? ["phone"] : [];
  return { strong, possible };
}
