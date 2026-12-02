/** One table of contact values, run through BOTH the TypeScript rule (src/lib/customer-identity.ts) and the database functions (private.norm_*, phone_possible),
 *  so the two cannot drift apart. Used by tests/customer-identity.test.ts and tests/customer-identity-db.test.ts. */
export type Expected = "strong" | "possible" | "none";

/** [a, b, expected relationship of the two phone numbers] */
export const PHONE_PAIRS: [string | null, string | null, Expected][] = [
  // both explicit: every digit must be equal
  ["+91 98765 43210", "+91-98765-43210", "strong"],
  ["+91 98765 43210", "0091 98765 43210", "strong"],
  ["(+91) 98765 43210", "+919876543210", "strong"],
  ["+91 98765 43210", "+44 98765 43210", "none"],            // same last ten digits, different country
  ["+1 415 555 0123", "+91 415 555 0123", "none"],
  ["+91 98765 43210", "+91 98765 43211", "none"],
  // neither explicit: last ten digits, both at least ten digits
  ["98765 43210", "098765 43210", "strong"],
  ["98765 43210", "(987) 654-3210", "strong"],
  ["919876543210", "9876543210", "strong"],                 // a country code typed without a plus is still "no explicit code"
  ["98765 43210", "98765 43211", "none"],
  // under ten digits: every digit must be equal
  ["9876543", "9876543", "strong"],
  ["9876543", "09876543", "none"],
  ["9876543", "98765432", "none"],
  // one explicit, one not: only ever a possible match
  ["+91 98765 43210", "98765 43210", "possible"],
  ["98765 43210", "+91 98765 43210", "possible"],
  ["+91 98765 43210", "098765 43210", "possible"],
  ["+91 9876543", "9876543", "none"],                       // under ten digits has no tail, so nothing to compare
  ["+44 98765 43210", "98765 43210", "possible"],
  // junk, repeated-digit, ascending and implausible values never match, not even themselves
  ["0000000000", "0000000000", "none"],
  ["1234567890", "1234567890", "none"],
  ["1212121212", "1212121212", "none"],
  ["12345", "12345", "none"],
  ["123456789012345678", "123456789012345678", "none"],
  ["Not recorded", "Not recorded", "none"],
  ["n/a", "n/a", "none"],
  ["", "", "none"],
  [null, null, "none"],
  [null, "+91 98765 43210", "none"],
];

/** [raw, expected normalised email or null] */
export const EMAILS: [string | null, string | null][] = [
  ["Asha@Example.COM", "asha@example.com"],
  ["  asha@example.com  ", "asha@example.com"],
  ["asha@example", "asha@example"],
  ["not an email", null],
  ["asha@@example.com", null],
  ["a b@example.com", null],
  ["Not recorded", null],
  ["", null],
  [null, null],
];

/** [raw, expected normalised Instagram handle or null] */
export const HANDLES: [string | null, string | null][] = [
  ["@Asha.Rao", "asha.rao"],
  ["@@asha.rao", "asha.rao"],
  ["  asha.rao ", "asha.rao"],
  ["Not recorded", null],
  ["@", null],
  ["", null],
  [null, null],
];

/** [raw, expected comparison key or null] (the key is what the database indexes and compares) */
export const PHONE_KEYS: [string | null, string | null][] = [
  ["+91 98765 43210", "x919876543210"],
  ["0091 98765 43210", "x919876543210"],
  ["(+91) 98765 43210", "x919876543210"],
  ["98765 43210", "n9876543210"],
  ["098765 43210", "n9876543210"],
  ["919876543210", "n9876543210"],
  ["9876543", "n9876543"],
  ["1234567890", null],
  ["0000000000", null],
  ["12345", null],
  ["Not recorded", null],
  [null, null],
];
