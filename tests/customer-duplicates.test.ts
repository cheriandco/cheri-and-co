import { describe, expect, it } from "vitest";
import { duplicateMessage, findDuplicateCustomer, type KnownCustomer } from "@/lib/customer-duplicates";

const person = (id: string, name: string, c: Partial<Pick<KnownCustomer, "email" | "phone" | "instagram">> = {}): KnownCustomer => ({ id, name, email: null, phone: null, instagram: null, ...c });
const none = { email: null, phone: null, instagram: null };

const meera = person("c1", "Meera", { email: "Meera@Example.com", phone: "+91 98765 43210", instagram: "@meera.styles" });
const ravi = person("c2", "Ravi", { email: "ravi@example.com" });
const all = [meera, ravi];

describe("findDuplicateCustomer: adding a customer", () => {
  it("finds the same email whatever the case or spacing", () => {
    expect(findDuplicateCustomer(all, { ...none, email: "  meera@example.COM " })).toEqual({ id: "c1", name: "Meera", field: "email" });
  });
  it("finds the same phone number written another way when both carry the same country code", () => {
    expect(findDuplicateCustomer(all, { ...none, phone: "+91 98765-43210" })).toEqual({ id: "c1", name: "Meera", field: "phone" });
    expect(findDuplicateCustomer(all, { ...none, phone: "0091 (98765) 43210" })?.field).toBe("phone");
  });
  it("matches two numbers that both have no country code on their last ten digits", () => {
    const local = [person("c9", "Local", { phone: "98765 43210" })];
    expect(findDuplicateCustomer(local, { ...none, phone: "098765 43210" })?.field).toBe("phone");
    expect(findDuplicateCustomer(local, { ...none, phone: "(987) 654-3210" })?.field).toBe("phone");
  });
  it("does not match automatically when only one number has a country code, or when the codes differ", () => {
    expect(findDuplicateCustomer(all, { ...none, phone: "098765 43210" })).toBeNull(); // a person reviews it: see compareCustomers
    expect(findDuplicateCustomer(all, { ...none, phone: "+44 98765 43210" })).toBeNull();
  });
  it("finds the same Instagram handle with or without the @ and in any case", () => {
    expect(findDuplicateCustomer(all, { ...none, instagram: "MEERA.styles" })).toEqual({ id: "c1", name: "Meera", field: "instagram" });
  });
  it("reports the first customer who clashes", () => {
    expect(findDuplicateCustomer(all, { ...none, email: "ravi@example.com" })?.id).toBe("c2");
  });
  it("a different person is not a duplicate", () => {
    expect(findDuplicateCustomer(all, { email: "new@example.com", phone: "+91 91234 56789", instagram: "@new" })).toBeNull();
  });
  it("a phone number too short to identify anyone never matches", () => {
    expect(findDuplicateCustomer([person("c3", "Short", { phone: "12345" })], { ...none, phone: "12345" })).toBeNull();
  });
  it("no contact details means nothing to compare, so two blank customers are not duplicates", () => {
    expect(findDuplicateCustomer([person("c3", "Asha")], { ...none })).toBeNull();
    expect(findDuplicateCustomer([person("c3", "Asha")], { ...none })).toBeNull();
  });
  it("two blank fields never match each other", () => {
    expect(findDuplicateCustomer([person("c3", "Asha", { email: "" })], { ...none, email: "" })).toBeNull();
  });
});

describe("findDuplicateCustomer: editing a customer", () => {
  const edit = (id: string) => ({ id, current: all.find((c) => c.id === id)! });

  it("skips the customer being edited", () => {
    expect(findDuplicateCustomer(all, { email: "meera@example.com", phone: "+91 98765 43210", instagram: "@meera.styles" }, edit("c1"))).toBeNull();
  });
  it("refuses an edit that adds a detail another customer already has", () => {
    expect(findDuplicateCustomer(all, { ...none, email: "Meera@example.com" }, edit("c2"))).toEqual({ id: "c1", name: "Meera", field: "email" });
  });
  it("checks only what the edit adds: an existing shared detail does not block other changes", () => {
    const a = person("a", "Asha", { email: "shared@example.com" });
    const b = person("b", "Bela", { email: "shared@example.com" });
    expect(findDuplicateCustomer([a, b], { ...none, email: "shared@example.com" }, { id: "b", current: b })).toBeNull();
    // but moving to a different clashing detail is still caught
    expect(findDuplicateCustomer([a, b, meera], { ...none, email: "meera@example.com" }, { id: "b", current: b })?.id).toBe("c1");
  });
});

describe("duplicateMessage", () => {
  it("names the customer and the detail, and says what to do", () => {
    expect(duplicateMessage({ id: "c1", name: "Meera", field: "email" })).toBe("Meera already has this email address. Open that customer instead of saving a duplicate.");
    expect(duplicateMessage({ id: "c1", name: "Meera", field: "phone" })).toContain("phone number");
    expect(duplicateMessage({ id: "c1", name: "Meera", field: "instagram" })).toContain("Instagram handle");
  });
});
