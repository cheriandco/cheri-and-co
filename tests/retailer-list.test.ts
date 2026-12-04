/** Retailers screen: search, stage filter and paging. Pure functions over rows already loaded for the organisation. */
import { describe, expect, it } from "vitest";
import { filterByStage, searchRetailers, viewRetailers, RETAILER_PAGE_SIZE } from "@/lib/retailer-list";
import type { PipelineStage, Retailer } from "@/types";

const r = (id: string, o: Partial<Retailer> = {}): Retailer => ({
  id, business: `Shop ${id}`, location: "Pune", category: "Boutique", score: 50, temperature: "WARM", status: "Open", lastActivity: "today", contact: "", email: "", phone: "",
  instagram: "", website: "", mapsUrl: "", qualification: "", stage: "new", ...o,
});
const rows: Retailer[] = [
  r("a", { business: "Aurelia Boutique", location: "Pune", email: "hello@aurelia.example", phone: "+91 98765 43210", instagram: "@aurelia.pune", stage: "negotiation" }),
  r("b", { business: "Gilded Aisle", location: "Mumbai", category: "Gift store", contact: "Farah Ali", stage: "won" }),
  r("c", { business: "Kurta Corner", location: "Not recorded", email: "Not recorded", phone: "Not recorded", stage: "lost" }),
  r("d", { business: "Saree House", location: "Goa", stage: "contacted" }),
];

describe("search", () => {
  it("matches business, place, category, contact, email, Instagram (with or without @), and phone digits, ignoring case", () => {
    expect(searchRetailers(rows, "AURELIA").map((x) => x.id)).toEqual(["a"]);
    expect(searchRetailers(rows, "mumbai").map((x) => x.id)).toEqual(["b"]);
    expect(searchRetailers(rows, "gift").map((x) => x.id)).toEqual(["b"]);
    expect(searchRetailers(rows, "farah").map((x) => x.id)).toEqual(["b"]);
    expect(searchRetailers(rows, "hello@aurelia").map((x) => x.id)).toEqual(["a"]);
    expect(searchRetailers(rows, "@aurelia.pune").map((x) => x.id)).toEqual(["a"]);
    expect(searchRetailers(rows, "aurelia.pune").map((x) => x.id)).toEqual(["a"]);
    expect(searchRetailers(rows, "98765 43210").map((x) => x.id)).toEqual(["a"]);
  });
  it("a blank search returns everything; a phone search needs at least 3 digits", () => {
    expect(searchRetailers(rows, "  ")).toHaveLength(4);
    expect(searchRetailers(rows, "98")).toHaveLength(0);
  });
  it("the 'Not recorded' placeholder is not data and cannot be searched for", () => {
    expect(searchRetailers(rows, "not recorded")).toHaveLength(0);
  });
});

describe("stage filter", () => {
  it("open means not won and not lost; a stage name means exactly that stage", () => {
    expect(filterByStage(rows, "open").map((x) => x.id)).toEqual(["a", "d"]);
    expect(filterByStage(rows, "won").map((x) => x.id)).toEqual(["b"]);
    expect(filterByStage(rows, "lost").map((x) => x.id)).toEqual(["c"]);
    expect(filterByStage(rows, "all")).toHaveLength(4);
  });
});

describe("view: search, filter and paging together", () => {
  it("combines the search and the stage filter", () => {
    const v = viewRetailers(rows, "a", "open", undefined);
    expect(v.rows.map((x) => x.id)).toEqual(["a", "d"]);
    expect(v).toMatchObject({ total: 2, page: 1, pages: 1, stage: "open", query: "a" });
  });
  it("an unknown stage filter falls back to all, and an over-long query is cut to 100 characters", () => {
    expect(viewRetailers(rows, undefined, "hacked'; drop", undefined).stage).toBe("all");
    expect(viewRetailers(rows, "x".repeat(300), undefined, undefined).query).toHaveLength(100);
  });
  it("pages are 25 per page; a malformed, zero or out-of-range page falls back to the nearest valid one", () => {
    const many = Array.from({ length: 60 }, (_, i) => r(String(i), { stage: ("new" as PipelineStage) }));
    expect(RETAILER_PAGE_SIZE).toBe(25);
    const v = viewRetailers(many, "", "all", "2");
    expect(v).toMatchObject({ total: 60, page: 2, pages: 3 });
    expect(v.rows).toHaveLength(25);
    expect(viewRetailers(many, "", "all", "99").page).toBe(3);
    expect(viewRetailers(many, "", "all", "-4").page).toBe(1);
    expect(viewRetailers(many, "", "all", "abc").page).toBe(1);
  });
  it("nothing matching gives an empty page, not an error", () => {
    expect(viewRetailers(rows, "zzzz", "all", undefined)).toMatchObject({ rows: [], total: 0, page: 1, pages: 1 });
  });
});
