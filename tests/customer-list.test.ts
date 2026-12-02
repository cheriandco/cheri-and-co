import { describe, expect, it } from "vitest";
import { CUSTOMER_PAGE_SIZE, searchCustomers, viewCustomers } from "@/lib/customer-list";
import type { Customer } from "@/types";

const c = (i: number, o: Partial<Customer> = {}): Customer => ({ id: `c${i}`, name: `Customer ${i}`, instagram: "", phone: "", email: "", city: "", firstSeen: "2026-11-01", interests: [], amazonClicks: 0, flipkartClicks: 0, purchases: 0, ...o });
const meera = c(100, { name: "Meera Kapoor", email: "Meera@Example.com", phone: "+91 98765 43210", instagram: "@meera.styles", city: "Pune", interests: ["pearl"] });
const many = Array.from({ length: 60 }, (_, i) => c(i));

describe("searchCustomers", () => {
  const all = [meera, c(1)];
  it("matches name, email, city and interest in any case", () => {
    for (const q of ["meera", "EXAMPLE.com", "pune", "Pearl"]) expect(searchCustomers(all, q)).toEqual([meera]);
  });
  it("matches an Instagram handle with or without @", () => {
    expect(searchCustomers(all, "@meera.styles")).toEqual([meera]);
    expect(searchCustomers(all, "meera.styles")).toEqual([meera]);
  });
  it("matches a phone number however it is typed, but not on fewer than three digits", () => {
    expect(searchCustomers(all, "98765-43210")).toEqual([meera]);
    expect(searchCustomers(all, "43")).toEqual([]);
  });
  it("a blank query returns everyone and a query with no match returns no one", () => {
    expect(searchCustomers(all, "  ")).toEqual(all);
    expect(searchCustomers(all, "zzz")).toEqual([]);
  });
});

describe("viewCustomers", () => {
  it("pages in fixed sizes and reports totals", () => {
    const v = viewCustomers(many, undefined, undefined);
    expect(v).toMatchObject({ total: 60, page: 1, pages: 3 });
    expect(v.rows).toHaveLength(CUSTOMER_PAGE_SIZE);
    expect(viewCustomers(many, "", "3").rows).toHaveLength(10);
  });
  it("a malformed or out-of-range page falls back to the nearest valid one", () => {
    expect(viewCustomers(many, "", "abc").page).toBe(1);
    expect(viewCustomers(many, "", "-4").page).toBe(1);
    expect(viewCustomers(many, "", "99").page).toBe(3);
  });
  it("search narrows first, then pages", () => {
    const v = viewCustomers([...many, meera], "meera", "5");
    expect(v).toMatchObject({ total: 1, page: 1, pages: 1, query: "meera" });
    expect(v.rows).toEqual([meera]);
  });
  it("an empty list is one empty page, and an over-long query is cut", () => {
    expect(viewCustomers([], undefined, undefined)).toMatchObject({ total: 0, page: 1, pages: 1, rows: [] });
    expect(viewCustomers(many, "x".repeat(500), undefined).query).toHaveLength(100);
  });
});
