/** CSV import reliability: honest summaries, partial failures, and concurrent writers.
 *
 *  The Supabase client is a STATEFUL recording fake: inserts are stored and later reads see them, and a hook lets a test act as "another writer" at an exact moment.
 *  These tests prove the application logic only. They do not prove the real database, its locks or RLS.
 *
 *  WHAT THE CONCURRENCY TESTS SHOW (and what they do not): the import re-reads the organisation's records every FRESH_READ_EVERY rows, so a record another writer
 *  added EARLIER is noticed and skipped. That NARROWS the race window; it does NOT eliminate it: a record added by another writer after the last fresh read and
 *  before our insert is saved twice unless the database refuses it. For customers the database guard is the identity trigger (migration 20261121, written but
 *  not applied); retailers, tasks and orders have no database guard yet. The "window that stays open" test below pins this on purpose, so nobody reads the
 *  application-level re-read as a guarantee. */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

type Row = Record<string, unknown>;
type Fault = { code?: string; message: string; details?: string };
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  reads: { customers: 0 },
  /** Runs just before an insert is stored. Return an error to refuse it. `n` counts customer inserts from 1. */
  beforeInsert: null as null | ((table: string, n: number, payload: Record<string, unknown>) => { code?: string; message: string; details?: string } | null | void),
  customerInserts: 0,
  seq: 0,
  logFails: false,
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1", email: "u1@test.invalid" } }, error: null }) },
    rpc: async () => ({ data: null, error: { code: "PGRST202", message: "not found" } }),
    from: (table: string) => {
      let op = "select"; let payload: Row = {}; const eq: Row = {}; let range: [number, number] | null = null; let single = false;
      const q: Record<string, unknown> = {
        select: () => q,
        insert: (p: Row) => { op = "insert"; payload = p; return q; },
        update: (p: Row) => { op = "update"; payload = p; return q; },
        eq: (k: string, v: unknown) => { eq[k] = v; return q; },
        not: () => q, gte: () => q, in: () => q, order: () => q, limit: () => q,
        range: (a: number, b: number) => { range = [a, b]; return q; },
        single: () => { single = true; return q; },
        maybeSingle: () => { single = true; return q; },
        then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
          if (op === "insert") {
            if (table === "agent_activity" && h.logFails) return resolve({ data: null, error: { code: "XX000", message: "log down" } });
            const n = table === "customers" ? ++h.customerInserts : 0;
            const fault = h.beforeInsert?.(table, n, payload);
            if (fault) return resolve({ data: null, error: fault });
            const row = { id: `new-${++h.seq}`, created_at: "2026-12-01T00:00:00Z", phone: null, instagram: null, city: null, interests: null, ...payload };
            (h.tables[table] ??= []).push(row);
            return resolve({ data: single ? row : [row], error: null });
          }
          if (table === "customers" && op === "select") h.reads.customers++;
          const all = (h.tables[table] ?? []).filter((r) => Object.entries(eq).every(([k, v]) => r[k] === v));
          const rows = range ? all.slice(range[0], range[1] + 1) : all;
          return resolve({ data: single ? (rows[0] ?? null) : rows, error: null });
        },
      };
      return q;
    },
  }),
}));

import { POST as importRoute } from "@/app/api/import/[resource]/route";
import { FRESH_READ_EVERY, runImport } from "@/services/import";

const ORG = "11111111-1111-4111-8111-111111111111";
const HEAD = "name,email,phone,instagram,city,interests\n";
const rowsOf = (n: number, prefix = "p") => Array.from({ length: n }, (_, i) => `${prefix}${i + 1},${prefix}${i + 1}@example.com,,,,`).join("\n") + "\n";
const customers = () => h.tables.customers.filter((c) => c.org_id === ORG);
const emails = () => customers().map((c) => c.email);
const TRIGGER: Fault = { code: "23505", message: 'duplicate key value violates unique constraint "customers_identity"', details: "field=email" };
const accounted = (s: { total: number; created: number; duplicates: number; invalid: number; failed: number; notAttempted: number }) =>
  s.created + s.duplicates + s.invalid + s.failed + s.notAttempted;

beforeEach(() => {
  vi.stubEnv("AUTH_MODE", "required");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test");
  h.beforeInsert = null; h.customerInserts = 0; h.seq = 0; h.reads.customers = 0; h.logFails = false;
  h.tables = {
    customers: [{ id: "c0", org_id: ORG, name: "Existing", email: "existing@example.com" }],
    orders: [], tasks: [], retailers: [], leads: [], agent_activity: [], profiles: [],
    memberships: [{ user_id: "u1", org_id: ORG, role: "owner", organizations: { is_demo: false } }],
  };
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("every row is accounted for in the summary", () => {
  it("a clean import: counts add up and the message says so", async () => {
    const out = await runImport("customers", HEAD + rowsOf(3));
    expect(out?.summary).toMatchObject({ total: 3, created: 3, duplicates: 0, invalid: 0, failed: 0, notAttempted: 0, status: "complete", stoppedReason: null });
    expect(out?.summary.message).toBe("Imported 3 of 3 rows.");
  });

  it("invalid rows and duplicates are counted, and the valid rows around them are saved", async () => {
    const csv = `${HEAD}Good,good@example.com,,,,\nBad,not-an-email,,,,\nSame As Existing,existing@example.com,,,,\nGood Again,GOOD@example.com,,,,\n`;
    const out = await runImport("customers", csv);
    expect(out?.created).toBe(1);
    expect(out?.summary).toMatchObject({ total: 4, created: 1, duplicates: 2, invalid: 1, failed: 0, notAttempted: 0, status: "complete" });
    expect(accounted(out!.summary)).toBe(out!.summary.total); // no row is lost
    expect(emails()).toEqual(["existing@example.com", "good@example.com"]);
  });

  it("a row the database refuses is a failure with its line; the others still save, and the summary says partial", async () => {
    h.beforeInsert = (t, n) => (t === "customers" && n === 2 ? { code: "42501", message: "row-level security" } : null);
    const out = await runImport("customers", HEAD + rowsOf(3));
    expect(out?.created).toBe(2);
    expect(out?.failed).toEqual([{ line: 3, label: "p2", error: "You do not have permission to do this" }]);
    expect(out?.summary).toMatchObject({ created: 2, failed: 1, status: "partial" });
    expect(out?.summary.message).toMatch(/1 row could not be saved/);
    expect(out?.summary.message).toMatch(/import the file again/);
  });

  it("nothing is saved when nothing is ready, and the summary does not claim otherwise", async () => {
    const out = await runImport("customers", `${HEAD}Bad,nope,,,,\n`);
    expect(out?.summary).toMatchObject({ created: 0, invalid: 1, status: "nothing_saved" });
    expect(h.tables.customers).toHaveLength(1);
  });

  it("the route returns the same structured summary", async () => {
    const headers = { host: "app.test", origin: "https://app.test", "content-type": "application/json" };
    const res = await importRoute(new Request("https://app.test/api/import/customers", { method: "POST", headers, body: JSON.stringify({ csv: HEAD + rowsOf(2), commit: true }) }), { params: Promise.resolve({ resource: "customers" }) });
    const out = await res.json();
    expect(res.status).toBe(200);
    expect(out).toMatchObject({ created: 2, failed: [], skipped: [], notAttempted: [], summary: { status: "complete", created: 2 } });
  });
});

describe("partial failures are reported accurately", () => {
  it("failures in a row stop the import: the rest are reported as not tried, never silently dropped", async () => {
    h.beforeInsert = (t, n) => (t === "customers" && n >= 3 ? { code: "XX000", message: "db is down" } : null);
    const out = await runImport("customers", HEAD + rowsOf(10));
    expect(out?.created).toBe(2);
    expect(out?.failed.map((f) => f.line)).toEqual([4, 5, 6]);
    expect(out?.notAttempted.map((r) => r.line)).toEqual([7, 8, 9, 10, 11]);
    expect(out?.summary).toMatchObject({ created: 2, failed: 3, notAttempted: 5, status: "partial" });
    expect(out?.summary.stoppedReason).toMatch(/stopped after 3 rows in a row/);
    expect(h.customerInserts).toBe(5); // rows 7 to 11 were never sent to the database
    expect(accounted(out!.summary)).toBe(out!.summary.total);
  });

  it("a conflict does not count toward stopping: every conflicting row is reported as skipped and later rows still save", async () => {
    h.beforeInsert = (t, n) => (t === "customers" && n <= 4 ? TRIGGER : null);
    const out = await runImport("customers", HEAD + rowsOf(6));
    expect(out?.created).toBe(2);
    expect(out?.skipped).toHaveLength(4);
    expect(out?.failed).toEqual([]);
    expect(out?.summary).toMatchObject({ created: 2, duplicates: 4, failed: 0, notAttempted: 0, status: "complete" });
  });

  it("running out of time stops cleanly: saved rows stay saved, the rest are listed, and importing again finishes the job", async () => {
    let t = 0;
    const out = await runImport("customers", HEAD + rowsOf(6), { timeBudgetMs: 100, now: () => (t += 30) });
    expect(out?.created).toBeGreaterThan(0);
    expect(out?.created).toBeLessThan(6);
    expect(out?.notAttempted.length).toBe(6 - out!.created);
    expect(out?.summary).toMatchObject({ status: "partial", stoppedReason: "The import ran out of time and stopped." });
    expect(out?.summary.message).toMatch(/will be skipped as duplicates/);
    const again = await runImport("customers", HEAD + rowsOf(6));
    expect(again?.summary).toMatchObject({ created: 6 - out!.created, duplicates: out!.created, failed: 0, status: "complete" });
    expect(new Set(emails()).size).toBe(emails().length);
  });

  it("if the activity line cannot be written, the import still reports what it saved", async () => {
    h.logFails = true;
    const out = await runImport("customers", HEAD + rowsOf(2));
    expect(out?.summary).toMatchObject({ created: 2, status: "complete" });
  });

  it("a second import of the same file after the first finished saves nothing and says why", async () => {
    await runImport("customers", HEAD + rowsOf(4));
    const again = await runImport("customers", HEAD + rowsOf(4));
    expect(again?.summary).toMatchObject({ created: 0, duplicates: 4, status: "nothing_saved" });
    expect(customers()).toHaveLength(5);
  });
});

describe("concurrent writers: the application-level re-read NARROWS the race window, it does NOT eliminate it", () => {
  const size = FRESH_READ_EVERY * 3;

  it("a record another writer adds while the import is running is noticed at the next fresh read and skipped", async () => {
    const target = `p${FRESH_READ_EVERY + 2}@example.com`; // lands in the second group of rows
    h.beforeInsert = (t, n) => {
      if (t === "customers" && n === 2 && !emails().includes(target)) h.tables.customers.push({ id: "other-writer", org_id: ORG, name: "Other writer", email: target });
      return null;
    };
    const out = await runImport("customers", HEAD + rowsOf(size));
    expect(emails().filter((e) => e === target)).toHaveLength(1); // not saved twice
    expect(out?.skipped.map((r) => r.label)).toContain(`p${FRESH_READ_EVERY + 2}`);
    expect(out?.skipped[0].reason).toMatch(/added since the file was checked/);
    expect(out?.summary.duplicates).toBe(1);
  });

  it("THE WINDOW THAT STAYS OPEN: a record added after the last fresh read and before our own insert IS saved twice, because only the database can refuse it", async () => {
    const target = "p2@example.com"; // inside the first group: no fresh read happens between the check and this insert
    h.beforeInsert = (t, _n, payload) => {
      if (t === "customers" && payload.email === target && !emails().includes(target)) h.tables.customers.push({ id: "other-writer", org_id: ORG, name: "Other writer", email: target });
      return null;
    };
    await runImport("customers", HEAD + rowsOf(3));
    // This is the documented limit, pinned on purpose: two customers now share an email. Closing it needs the database guard (migration 20261121, unapplied).
    expect(emails().filter((e) => e === target)).toHaveLength(2);
  });

  it("the same window with the database guard: the identity trigger's refusal is reported as skipped, so no duplicate is stored", async () => {
    const target = "p2@example.com";
    h.beforeInsert = (t, _n, payload) => {
      if (t !== "customers" || payload.email !== target) return null;
      if (!emails().includes(target)) h.tables.customers.push({ id: "other-writer", org_id: ORG, name: "Other writer", email: target });
      return TRIGGER; // what the trigger would answer once it is applied
    };
    const out = await runImport("customers", HEAD + rowsOf(3));
    expect(emails().filter((e) => e === target)).toHaveLength(1);
    expect(out?.skipped).toHaveLength(1);
    expect(out?.summary).toMatchObject({ created: 2, duplicates: 1, failed: 0 });
  });

  it("two imports of the same file running at the same time can overlap: every row is accounted for, and the overlap is bounded but not prevented", async () => {
    const [a, b] = await Promise.all([runImport("customers", HEAD + rowsOf(size)), runImport("customers", HEAD + rowsOf(size))]);
    for (const o of [a!, b!]) expect(accounted(o.summary)).toBe(o.summary.total);
    const total = a!.created + b!.created;
    expect(total).toBeGreaterThanOrEqual(size);   // every row was saved by at least one import
    expect(total).toBeLessThanOrEqual(size * 2);  // at worst twice: without a database guard the overlap is not prevented
    expect(customers().length).toBe(1 + total);
  });
});

describe("a small file costs no extra reads", () => {
  it("fresh reads happen only between groups of FRESH_READ_EVERY rows", async () => {
    await runImport("customers", HEAD + rowsOf(FRESH_READ_EVERY));
    const one = h.reads.customers; // the check itself
    h.reads.customers = 0; h.tables.customers = h.tables.customers.slice(0, 1); h.customerInserts = 0;
    await runImport("customers", HEAD + rowsOf(FRESH_READ_EVERY * 3, "q"));
    expect(h.reads.customers).toBe(one * 3); // the check plus two fresh reads
  });
});
