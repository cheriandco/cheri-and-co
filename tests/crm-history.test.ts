/** Customer history: every line written about a customer carries that customer's id, and the customer screen reads only those lines (never another customer's, never another
 *  organisation's). Stateful recording fake client: inserts are stored and later reads see them. Proves the application logic, not Row Level Security. */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  /** Runs just before an insert is stored. Return an error to refuse it. `n` counts customer inserts from 1. */
  seq: 0,
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "99999999-9999-4999-8999-999999999999", email: "u1@test.invalid" } }, error: null }) },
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
            const row = { id: `00000000-0000-4000-8000-${String(++h.seq).padStart(12, "0")}`, created_at: "2026-12-01T00:00:00Z", phone: null, instagram: null, city: null, interests: null, ...payload };
            (h.tables[table] ??= []).push(row);
            return resolve({ data: single ? row : [row], error: null });
          }
          const all = (h.tables[table] ?? []).filter((r) => Object.entries(eq).every(([k, v]) => r[k] === v));
          const rows = range ? all.slice(range[0], range[1] + 1) : all;
          return resolve({ data: single ? (rows[0] ?? null) : rows, error: null });
        },
      };
      return q;
    },
  }),
}));


import { createCustomer, getCustomerActivity, updateCustomer, createOrder, updateOrderStatus } from "@/services";

const ORG = "11111111-1111-4111-8111-111111111111";
const input = (name: string, email: string) => ({ name, email, phone: "", instagram: "", city: "Pune", interests: [] });
const lines = async (id: string) => (await getCustomerActivity(id)).map((a) => a.text).sort();

beforeEach(() => {
  vi.stubEnv("AUTH_MODE", "required");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test");
  h.seq = 0;
  h.tables = { customers: [], orders: [], tasks: [], leads: [], profiles: [], agent_activity: [], memberships: [{ user_id: "99999999-9999-4999-8999-999999999999", org_id: ORG, role: "owner", organizations: { is_demo: false } }] };
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("a customer's own history", () => {
  it("shows what happened to this customer, and nothing about anyone else", async () => {
    const a = await createCustomer(input("Asha", "asha@example.com"));
    const b = await createCustomer(input("Bina", "bina@example.com"));
    await updateCustomer(a!.id, { ...input("Asha K", "asha@example.com") });
    expect(await lines(a!.id)).toEqual(["Added customer: Asha", "Updated customer: Asha K"]);
    expect(await lines(b!.id)).toEqual(["Added customer: Bina"]);
  });

  it("orders recorded for the customer, and their status changes, appear on that customer only", async () => {
    const a = await createCustomer(input("Asha", "asha@example.com"));
    const b = await createCustomer(input("Bina", "bina@example.com"));
    const order = (await createOrder({ customerId: a!.id, retailerId: null, channel: "instagram", status: "new", total: 1499, lineItems: [], orderedAt: null }))!;
    h.tables.orders = [{ id: order.id, org_id: ORG, customer_id: a!.id, retailer_id: null, channel: "instagram", status: "new", total: 1499, line_items: [], ordered_at: "2026-12-01T00:00:00Z" }];
    await updateOrderStatus(order.id, "paid");
    expect(await lines(a!.id)).toEqual(["Added customer: Asha", "Marked an order paid", "Recorded a instagram order"]);
    expect(await lines(b!.id)).toEqual(["Added customer: Bina"]);
  });

  it("an organisation-wide line without a customer (an import summary) is not on any customer's page", async () => {
    const a = await createCustomer(input("Asha", "asha@example.com"));
    h.tables.agent_activity.push({ id: "x", org_id: ORG, agent: "crm", action: "Imported 5 customers from a CSV file", ref_type: null, ref_id: null, actor_id: null, created_at: "2026-12-01T00:00:00Z" });
    expect(await lines(a!.id)).toEqual(["Added customer: Asha"]);
  });

  it("another organisation's lines for the same id are never returned, and a malformed id returns nothing", async () => {
    const a = await createCustomer(input("Asha", "asha@example.com"));
    h.tables.agent_activity.push({ id: "y", org_id: "other-org", agent: "crm", action: "Secret line", ref_type: "customer", ref_id: a!.id, actor_id: null, created_at: "2026-12-01T00:00:00Z" });
    expect(await lines(a!.id)).toEqual(["Added customer: Asha"]);
    expect(await getCustomerActivity("not-a-uuid")).toEqual([]);
  });

  it("a line is tied to a record only when the id is a real id", async () => {
    await createCustomer(input("Asha", "asha@example.com"));
    const stored = h.tables.agent_activity.filter((r) => r.ref_type === "customer");
    expect(stored).toHaveLength(1);
    expect(stored[0].ref_id).toBe(h.tables.customers[0].id);
  });
});
