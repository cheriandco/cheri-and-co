/** Customers screen: search and paging over rows already loaded for this organisation. Pure: no database, no network. The API and the data read are unchanged;
 *  this only decides which of the already-allowed rows the page shows. */
import type { Customer } from "@/types";

export const CUSTOMER_PAGE_SIZE = 25;

/** Case-insensitive match on name, email, Instagram handle (with or without @), city, interests, or the digits of a phone number. */
export function searchCustomers(rows: Customer[], query: string): Customer[] {
  const q = query.trim().toLowerCase().replace(/^@/, "");
  if (!q) return rows;
  const digits = q.replace(/\D/g, "");
  return rows.filter((c) =>
    [c.name, c.email, c.instagram.replace(/^@/, ""), c.city, ...c.interests].some((v) => v.toLowerCase().includes(q))
    || (digits.length >= 3 && c.phone.replace(/\D/g, "").includes(digits)));
}

export interface CustomerView { rows: Customer[]; total: number; page: number; pages: number; query: string }

/** `page` is 1-based; a missing, malformed or out-of-range value falls back to the nearest valid page. */
export function viewCustomers(all: Customer[], rawQuery: string | undefined, rawPage: string | undefined, size = CUSTOMER_PAGE_SIZE): CustomerView {
  const query = (rawQuery ?? "").slice(0, 100).trim();
  const found = searchCustomers(all, query);
  const pages = Math.max(1, Math.ceil(found.length / size));
  const n = Number.parseInt(rawPage ?? "1", 10);
  const page = Number.isFinite(n) ? Math.min(Math.max(n, 1), pages) : 1;
  return { rows: found.slice((page - 1) * size, page * size), total: found.length, page, pages, query };
}
