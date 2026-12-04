/** The shared customer identity rule in TypeScript (src/lib/customer-identity.ts), the import keys built on it, and the conflict mapping the services share.
 *  Pure logic; the same value tables are run against the database functions in tests/customer-identity-db.test.ts. */
import { describe, expect, it } from "vitest";
import { compareCustomers, comparePhones, identityKeys, normEmail, normHandle, phoneInfo } from "@/lib/customer-identity";
import { customerKeys } from "@/lib/import";
import { findDuplicateCustomer } from "@/lib/customer-duplicates";
import { customerIdentityConflict } from "@/services/customer-conflict";
import { ConflictError } from "@/lib/auth/access";
import { EMAILS, HANDLES, PHONE_KEYS, PHONE_PAIRS } from "./fixtures/identity-cases";

describe("normalisers", () => {
  it.each(EMAILS)("email %j -> %j", (raw, want) => expect(normEmail(raw)).toBe(want));
  it.each(HANDLES)("Instagram %j -> %j", (raw, want) => expect(normHandle(raw)).toBe(want));
  it.each(PHONE_KEYS)("phone %j -> key %j", (raw, want) => expect(phoneInfo(raw)?.key ?? null).toBe(want));
});

describe("phone policy", () => {
  it.each(PHONE_PAIRS)("%j vs %j is %s", (a, b, want) => {
    expect(comparePhones(a, b)).toBe(want);
    expect(comparePhones(b, a)).toBe(want); // symmetric
  });
  it("never reports a match for a value that has no key, not even against itself", () => {
    for (const j of ["0000000000", "1234567890", "12345", "Not recorded", ""]) expect(comparePhones(j, j)).toBe("none");
  });
});

describe("compareCustomers", () => {
  it("lists the shared strong details and only ever a possible phone", () => {
    expect(compareCustomers({ email: "A@b.co", phone: "+91 98765 43210" }, { email: " a@B.co ", phone: "+91-98765-43210" })).toEqual({ strong: ["email", "phone"], possible: [] });
    expect(compareCustomers({ phone: "+91 98765 43210" }, { phone: "98765 43210" })).toEqual({ strong: [], possible: ["phone"] });
    expect(compareCustomers({ instagram: "@x.y" }, { instagram: "X.Y" })).toEqual({ strong: ["instagram"], possible: [] });
    expect(compareCustomers({ phone: "+91 98765 43210" }, { phone: "+44 98765 43210" })).toEqual({ strong: [], possible: [] });
  });
  it("no contact details means no match at all (a name never counts)", () => {
    expect(compareCustomers({}, {})).toEqual({ strong: [], possible: [] });
    expect(identityKeys({ email: "", phone: "n/a", instagram: "Not recorded" })).toEqual({});
  });
});

describe("the CSV and CRM duplicate keys use the same rule", () => {
  const base = { name: "X", city: "", email: "", phone: "", instagram: "" };
  it("builds keys from normalised values and falls back to name plus city only with no contact detail", () => {
    expect(customerKeys({ ...base, email: " A@B.co ", phone: "+91 98765 43210", instagram: "@Foo" })).toEqual(["email:a@b.co", "phone:x919876543210", "instagram:foo"]);
    expect(customerKeys({ ...base, name: "Plain", city: "Pune" })).toEqual(["name:plain|pune"]);
    expect(customerKeys({ ...base, name: "Plain", city: "Pune", phone: "0000000000" })).toEqual(["name:plain|pune"]); // junk is not a contact detail
  });
  it("a possible phone match does not block a save", () => {
    const existing = [{ id: "c1", name: "Meera", email: null, phone: "+91 98765 43210", instagram: null }];
    expect(findDuplicateCustomer(existing, { email: null, phone: "98765 43210", instagram: null })).toBeNull();
    expect(findDuplicateCustomer(existing, { email: null, phone: "+91 98765-43210", instagram: null })?.field).toBe("phone");
  });
});

describe("customerIdentityConflict", () => {
  const trigger = (field: string) => ({ code: "23505", message: "Another customer in this organisation already has this phone number.", details: `customers_identity field=${field} id=abc` });
  it("turns the trigger's refusal into one ConflictError wording per field", () => {
    const e = customerIdentityConflict(trigger("email"));
    expect(e).toBeInstanceOf(ConflictError);
    expect(e?.message).toBe("Another customer already has this email address. Open that customer instead of saving a duplicate.");
    expect(customerIdentityConflict(trigger("instagram"))?.message).toMatch(/Instagram handle/);
    expect(customerIdentityConflict(trigger("phone"))?.message).toMatch(/phone number/);
  });
  it("ignores every other error, including other unique violations", () => {
    expect(customerIdentityConflict({ code: "23505", message: 'duplicate key value violates unique constraint "tasks_one_open_b2c_followup"' })).toBeNull();
    expect(customerIdentityConflict({ code: "42501", message: "customers_identity" })).toBeNull();
    expect(customerIdentityConflict(null)).toBeNull();
    expect(customerIdentityConflict(undefined)).toBeNull();
  });
  it("still answers when the detail is missing but the constraint is named", () => {
    expect(customerIdentityConflict({ code: "23505", message: 'violates constraint "customers_identity"' })?.message).toMatch(/contact detail/);
  });
});
