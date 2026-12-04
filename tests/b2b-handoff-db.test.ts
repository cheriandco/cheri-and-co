/** B2B won-lead handoff (B-7): the rules enforced BY THE DATABASE, run against the real migration SQL (foundation, B2C, B-1, B-3, B-4 and B-7) in PGlite.
 *  Supabase's own pieces are stubbed; nothing here talks to a hosted project. */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "bbbbbbbb-0000-0000-0000-000000000002";
const OWNER = "11111111-0000-0000-0000-000000000001";
const STAFF = "11111111-0000-0000-0000-000000000002";
const VIEWER = "11111111-0000-0000-0000-000000000003";
const OWNER_B = "22222222-0000-0000-0000-000000000001";
const OUTSIDER = "44444444-0000-0000-0000-000000000001";

const stub = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, raw_user_meta_data jsonb);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
`;
const file = (n: string) => readFileSync(`supabase/migrations/${n}.sql`, "utf8");
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- arbitrary JSON returned by the functions, asserted field by field
let db: PGlite;
let n = 0;
const id = (k: number) => `${String(k).padStart(8, "0")}-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const q = (v: string | null) => (v === null ? "null" : `'${v.replace(/'/g, "''")}'`);

async function as<T>(sub: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`select set_config('request.jwt.sub', '${sub}', false); set role authenticated;`);
  try { return await fn(); } finally { await db.exec("reset role; select set_config('request.jwt.sub', '', false);"); }
}
const rows = async (sql: string) => (await db.query<Json>(sql)).rows;
const count = async (table: string, where = "true") => (await rows(`select count(*)::int n from public.${table} where ${where}`))[0].n as number;
const handoff = (sub: string, org: string, lead: string, customer: unknown = null, order: unknown = null): Promise<Json> =>
  as(sub, async () => (await db.query<{ r: Json }>(`select public.complete_lead_handoff('${org}', '${lead}', ${customer ? `'${JSON.stringify(customer).replace(/'/g, "''")}'::jsonb` : "null"}, ${order ? `'${JSON.stringify(order)}'::jsonb` : "null"}) as r`)).rows[0].r);
const fails = async (sub: string, run: () => Promise<unknown>) => { try { await run(); return null; } catch (e) { return e as Error & { code?: string; detail?: string }; } };
const candidates = (sub: string, org: string, lead: string): Promise<Json> => as(sub, async () => (await db.query<{ r: Json }>(`select public.lead_handoff_candidates('${org}', '${lead}') as r`)).rows[0].r);

interface RetailerOpts { business?: string; email?: string | null; phone?: string | null; instagram?: string | null; org?: string; stage?: string }
/** A retailer with one lead. Seeded with triggers off so the lead can start at any stage; later moves go through the real rules. */
async function lead(o: RetailerOpts = {}): Promise<{ r: string; l: string }> {
  const org = o.org ?? ORG_A, r = id(1), l = id(2);
  await db.exec(`set session_replication_role = replica;
    insert into public.retailers (id, org_id, business, contact, email, phone, instagram, location) values ('${r}', '${org}', ${q(o.business ?? `Shop ${n}`)}, 'Asha Rao', ${q(o.email ?? null)}, ${q(o.phone ?? null)}, ${q(o.instagram ?? null)}, 'Pune');
    insert into public.leads (id, org_id, retailer_id, stage, score, temperature, source) values ('${l}', '${org}', '${r}', '${o.stage ?? "won"}', 70, 'WARM', 'manual');
    insert into public.lead_stage_history (org_id, lead_id, to_stage) values ('${org}', '${l}', '${o.stage ?? "won"}');
    set session_replication_role = origin;`);
  return { r, l };
}
async function customer(o: { org?: string; name?: string; email?: string | null; phone?: string | null; instagram?: string | null; city?: string | null }): Promise<string> {
  const cid = id(3);
  await db.exec(`insert into public.customers (id, org_id, name, email, phone, instagram, city) values ('${cid}', '${o.org ?? ORG_A}', ${q(o.name ?? "Someone")}, ${q(o.email ?? null)}, ${q(o.phone ?? null)}, ${q(o.instagram ?? null)}, ${q(o.city ?? null)})`);
  return cid;
}
async function order(o: { org?: string; customer?: string | null; retailer?: string | null; status?: string; total?: number }): Promise<string> {
  const oid = id(4);
  await db.exec(`insert into public.orders (id, org_id, customer_id, retailer_id, channel, status, total) values ('${oid}', '${o.org ?? ORG_A}', ${q(o.customer ?? null)}, ${q(o.retailer ?? null)}, 'b2b', '${o.status ?? "new"}', ${o.total ?? 1200})`);
  return oid;
}

describe("B2B won-lead handoff (real SQL)", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(stub);
    for (const m of ["20261101000000_foundation", "20261104000000_security_hardening", "20261113000000_product_description_image", "20261114000000_b2c_enquiries", "20261115000000_b2b_lead_integrity", "20261116000000_b2b_lead_tasks", "20261117000000_b2b_lead_activities", "20261119000000_b2b_won_handoff", "20261121000000_customer_identity"]) await db.exec(file(m));
    await db.exec(`
      insert into auth.users (id, raw_user_meta_data) values ('${OWNER}','{}'),('${STAFF}','{}'),('${VIEWER}','{}'),('${OWNER_B}','{}'),('${OUTSIDER}','{}');
      insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B');
      insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER}','owner'),('${ORG_A}','${STAFF}','staff'),('${ORG_A}','${VIEWER}','viewer'),('${ORG_B}','${OWNER_B}','owner');`);
  }, 60000);
  afterAll(async () => { await db.close(); });

  it("won lead with an existing customer: candidates are suggested by email, phone or Instagram and the person links one; nothing is created", async () => {
    const { r, l } = await lead({ business: "Aurelia", email: "Buyer@Aurelia.in", phone: "+91 98765-43210", instagram: "@aurelia" });
    const byEmail = await customer({ name: "Asha", email: "buyer@aurelia.in" });
    const byPhone = await customer({ name: "Asha R", phone: "+91 98765 43210" });
    await customer({ name: "National only", phone: "098765 43210" });   // no country code against the lead's +91: a possible match, never a suggestion
    await customer({ name: "Unrelated", email: "x@y.in", phone: "1112223334" });
    const cands = await candidates(STAFF, ORG_A, l);
    expect(cands.customers.map((c: Json) => c.id).sort()).toEqual([byEmail, byPhone].sort());
    expect(cands.customers.find((c: Json) => c.id === byEmail).reasons).toEqual(["email"]);
    expect(cands.customers.find((c: Json) => c.id === byPhone).reasons).toEqual(["phone"]);
    expect(cands.retailer).toMatchObject({ id: r, business: "Aurelia" });
    const before = await count("customers", `org_id = '${ORG_A}'`), ordersBefore = await count("orders");
    const res = await handoff(STAFF, ORG_A, l, { mode: "link", id: byEmail }, { mode: "none" });
    expect(res.outcome).toBe("created");
    expect(res.handoff).toMatchObject({ status: "completed", customer_id: byEmail, customer_origin: "linked", order_id: null, order_origin: "none", pending_reason: null, lead_id: l, retailer_id: r, created_by: STAFF });
    expect(res.handoff.completed_at).toBeTruthy();
    expect(await count("customers", `org_id = '${ORG_A}'`)).toBe(before);
    expect(await count("orders")).toBe(ordersBefore);
    expect((await rows(`select stage from public.leads where id = '${l}'`))[0].stage).toBe("won");          // the lead is preserved
    expect((await rows(`select business from public.retailers where id = '${r}'`))[0].business).toBe("Aurelia");
    const log = await rows(`select agent, ref_type, ref_id, actor_id, action from public.agent_activity where ref_id = '${l}'`);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ agent: "crm", ref_type: "lead", actor_id: STAFF });
    expect(log[0].action).toMatch(/Aurelia.*completed.*customer linked.*no order/);
  });

  it("won lead without a customer: creates the customer and a B2B order from the details the person supplied, never inventing anything else", async () => {
    const { r, l } = await lead({ business: "Bluebell" });
    const res = await handoff(STAFF, ORG_A, l, { mode: "create", name: "Bluebell Boutique", email: "hello@bluebell.in", phone: "98000 11122", city: "Pune", interests: ["sarees", " "] },
      { mode: "create", total: 45000.456, lineItems: [{ sku: "SAR-1", qty: 10 }] });
    expect(res.handoff).toMatchObject({ status: "completed", customer_origin: "created", order_origin: "created" });
    expect(res.customer).toMatchObject({ name: "Bluebell Boutique", email: "hello@bluebell.in", city: "Pune", interests: ["sarees"], org_id: ORG_A });
    expect(res.order).toMatchObject({ channel: "b2b", status: "new", retailer_id: r, customer_id: res.customer.id, org_id: ORG_A, line_items: [{ sku: "SAR-1", qty: 10 }] });
    expect(Number(res.order.total)).toBe(45000.46);
    expect(res.handoff).toMatchObject({ customer_id: res.customer.id, order_id: res.order.id });
  });

  it("duplicate customers are never created: a match by email, formatted phone or Instagram stops the call, names the matches, and writes nothing", async () => {
    const { l } = await lead({ business: "Dup1" });
    const existing = await customer({ name: "Old Customer", email: "dup@shop.in", phone: "+91 90000-00001", instagram: "@dupshop" });
    const before = await count("customers");
    for (const input of [{ email: "DUP@shop.in" }, { phone: "+91 9000000001" }, { instagram: "dupshop" }, { email: "other@x.in", phone: "(+91) 9000 000 001" }]) {
      const e = await fails(STAFF, () => handoff(STAFF, ORG_A, l, { mode: "create", name: "New Name", ...input }));
      expect(e?.message, JSON.stringify(input)).toMatch(/matching customer already exists/i);
      expect(JSON.parse(e?.detail ?? "[]")).toEqual([existing]);
    }
    expect(await count("customers")).toBe(before);
    expect(await count("lead_handoffs", `lead_id = '${l}'`)).toBe(0);
    // with no email, phone or handle the name and city decide
    await customer({ name: "Plain Name", city: "Pune" });
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, l, { mode: "create", name: "  plain NAME ", city: "pune" })))?.message).toMatch(/matching customer/i);
    expect(await fails(STAFF, () => handoff(STAFF, ORG_A, l, { mode: "create", name: "Plain Name", city: "Mumbai" }))).toBeNull();   // a different city is a different customer
  });

  it("existing order association: links an unlinked order of this retailer without editing it; refuses cancelled, returned, other-retailer, other-customer and already-linked orders", async () => {
    const { r, l } = await lead({ business: "OrderCo" });
    const { r: r2 } = await lead({ business: "Elsewhere" });
    const cust = await customer({ name: "OrderCo Buyer", email: "b@orderco.in" });
    const other = await customer({ name: "Other", email: "o@o.in" });
    const good = await order({ retailer: r, customer: null, total: 2500 });
    const bad = {
      cancelled: await order({ retailer: r, status: "cancelled" }), returned: await order({ retailer: r, status: "returned" }),
      otherRetailer: await order({ retailer: r2 }), otherCustomer: await order({ retailer: r, customer: other }),
    };
    const cands = await candidates(STAFF, ORG_A, l);
    expect(cands.orders.map((o: Json) => o.id).sort()).toEqual([good, bad.otherCustomer].sort());   // cancelled, returned and other-retailer orders are not offered
    const msg = { cancelled: /cancelled or returned/, returned: /cancelled or returned/, otherRetailer: /different retailer/, otherCustomer: /different customer/ };
    for (const [k, oid] of Object.entries(bad)) expect((await fails(STAFF, () => handoff(STAFF, ORG_A, l, { mode: "link", id: cust }, { mode: "link", id: oid })))?.message, k).toMatch(msg[k as keyof typeof msg]);
    expect(await count("lead_handoffs", `lead_id = '${l}'`)).toBe(0);
    const before = JSON.stringify(await rows(`select * from public.orders where id = '${good}'`));
    const res = await handoff(STAFF, ORG_A, l, { mode: "link", id: cust }, { mode: "link", id: good });
    expect(res.handoff).toMatchObject({ status: "completed", order_id: good, order_origin: "linked", customer_id: cust });
    expect(JSON.stringify(await rows(`select * from public.orders where id = '${good}'`))).toBe(before);   // the order is untouched
    // an order already linked to a handoff cannot be linked again, even from another lead of the same retailer
    await db.exec(`set session_replication_role = replica; insert into public.leads (id, org_id, retailer_id, stage) values ('${id(2)}', '${ORG_A}', '${r}', 'won'); set session_replication_role = origin;`);
    const second = (await rows(`select id from public.leads where retailer_id = '${r}' and id <> '${l}'`))[0].id;
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, second, { mode: "link", id: cust }, { mode: "link", id: good })))?.message).toMatch(/already linked/i);
    expect((await candidates(STAFF, ORG_A, second)).orders.map((o: Json) => o.id)).not.toContain(good);
  });

  it("missing order information: the handoff stays PENDING, the lead stays won, no order is invented, and a later call completes it without a second customer", async () => {
    const { l } = await lead({ business: "Pending Ltd" });
    const ordersBefore = await count("orders");
    for (const total of [undefined, 0, -5, null, ""]) {
      const l2 = (await lead({ business: `P ${String(total)}` })).l;
      const res = await handoff(STAFF, ORG_A, l2, { mode: "create", name: `Buyer ${String(total)}` }, { mode: "create", ...(total === undefined ? {} : { total }), lineItems: [] });
      expect(res.handoff, String(total)).toMatchObject({ status: "pending", pending_reason: "order_details_missing", order_id: null, order_origin: null, completed_at: null });
      expect(res.customer).toBeTruthy();
      expect(res.order).toBeNull();
    }
    expect(await count("orders")).toBe(ordersBefore);
    const first = await handoff(STAFF, ORG_A, l, { mode: "create", name: "Pending Buyer", email: "p@p.in" }, { mode: "create" });
    expect(first.handoff).toMatchObject({ status: "pending", pending_reason: "order_details_missing" });
    expect((await rows(`select stage from public.leads where id = '${l}'`))[0].stage).toBe("won");
    const customersBefore = await count("customers");
    const done = await handoff(STAFF, ORG_A, l, null, { mode: "create", total: 800 });
    expect(done.outcome).toBe("updated");
    expect(done.handoff).toMatchObject({ status: "completed", customer_id: first.customer.id, order_origin: "created", pending_reason: null });
    expect(done.order).toMatchObject({ customer_id: first.customer.id, total: 800 });
    expect(await count("customers")).toBe(customersBefore);           // the customer from the first call was reused
  });

  it("nothing chosen yet is also pending: no customer, or a customer but no decision about an order", async () => {
    const a = await lead(), b = await lead();
    expect((await handoff(STAFF, ORG_A, a.l)).handoff).toMatchObject({ status: "pending", pending_reason: "customer_not_chosen", customer_id: null });
    const cust = await customer({ name: "C", email: "c@c.in" });
    expect((await handoff(STAFF, ORG_A, b.l, { mode: "link", id: cust })).handoff).toMatchObject({ status: "pending", pending_reason: "order_not_decided", customer_id: cust });
    expect((await handoff(STAFF, ORG_A, a.l, null, { mode: "create", total: 100 })).handoff).toMatchObject({ status: "pending", pending_reason: "customer_not_chosen", order_id: null }); // an order needs a customer first
  });

  it("duplicate handoffs are impossible and retries are idempotent: the same request returns what is recorded, a different one is refused, and nothing is created twice", async () => {
    const { l } = await lead({ business: "Idem" });
    const create = { mode: "create", name: "Idem Buyer", email: "i@idem.in" }, mkOrder = { mode: "create", total: 999 };
    const first = await handoff(STAFF, ORG_A, l, create, mkOrder);
    const counts = async () => [await count("customers"), await count("orders"), await count("lead_handoffs"), await count("agent_activity")];
    const snapshot = await counts();
    for (let i = 0; i < 3; i++) {
      const again = await handoff(STAFF, ORG_A, l, create, mkOrder);
      expect(again.outcome).toBe("unchanged");
      expect(again.handoff.id).toBe(first.handoff.id);
      expect(again.customer.id).toBe(first.customer.id);
      expect(again.order.id).toBe(first.order.id);
    }
    expect((await handoff(STAFF, ORG_A, l, { mode: "link", id: first.customer.id }, { mode: "link", id: first.order.id })).outcome).toBe("unchanged");
    expect(await counts()).toEqual(snapshot);
    const other = await customer({ name: "Another", email: "z@z.in" });
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, l, { mode: "link", id: other }, { mode: "none" })))?.message).toMatch(/already been handed off/i);
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, l, { mode: "create", name: "Second" }, { mode: "create", total: 999 })))?.message).toMatch(/already been handed off/i);   // a create for a different customer is a different request: refused, not answered as if honoured
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, l, create, { mode: "create", total: 5 })))?.message).toMatch(/already been handed off/i);                                 // and so is a different order total
    expect(await fails(STAFF, () => handoff(STAFF, ORG_A, l, { mode: "create", name: " idem BUYER " }, { mode: "create" }))).toBeNull();                                           // same customer (case/space-insensitive), no total given: the same request again
    expect(await counts()).toEqual([snapshot[0] + 1, ...snapshot.slice(1)]);   // nothing new except the unrelated customer this test made for the refused request
    expect(await count("lead_handoffs", `lead_id = '${l}'`)).toBe(1);
    // the table itself refuses a second row for a lead, whoever writes it
    expect((await fails(STAFF, () => db.exec(`insert into public.lead_handoffs (org_id, lead_id, retailer_id, status, pending_reason) values ('${ORG_A}', '${l}', '${first.handoff.retailer_id}', 'pending', 'customer_not_chosen')`)))?.message).toMatch(/duplicate key|permission denied/i);
  });

  it("only a won lead can be handed off; a missing lead is refused", async () => {
    const open = await lead({ stage: "negotiation" });
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, open.l)))?.message).toMatch(/Only a won lead/);
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, id(9))))?.message).toMatch(/does not exist/);
    expect(await count("lead_handoffs", `lead_id = '${open.l}'`)).toBe(0);
  });

  it("cross-organisation links are impossible: another organisation's customer, order, lead or retailer cannot be linked", async () => {
    const a = await lead({ business: "OrgA" });
    const b = await lead({ org: ORG_B, business: "OrgB" });
    const custB = await customer({ org: ORG_B, name: "B Customer", email: "b@b.in" });
    const custA = await customer({ name: "A Customer", email: "a@a.in" });
    const ordB = await order({ org: ORG_B, retailer: b.r });
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, a.l, { mode: "link", id: custB })))?.message).toMatch(/customer does not exist/);
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, a.l, { mode: "link", id: custA }, { mode: "link", id: ordB })))?.message).toMatch(/order does not exist/);
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, b.l)))?.message).toMatch(/does not exist/);                       // org A caller, org B lead
    expect((await fails(OWNER_B, () => handoff(OWNER_B, ORG_A, a.l)))?.message).toMatch(/not authorized/);                   // org B caller, org A organisation
    expect((await fails(OWNER_B, () => handoff(OWNER_B, ORG_B, a.l)))?.message).toMatch(/does not exist/);                   // org B caller, org A lead id
    expect((await candidates(OWNER_B, ORG_B, a.l))).toBeNull();
    expect((await fails(OWNER_B, () => candidates(OWNER_B, ORG_A, a.l)))?.message).toMatch(/not a member/);
    expect(await count("lead_handoffs", `lead_id in ('${a.l}', '${b.l}')`)).toBe(0);
    // the composite foreign keys hold even for a role that bypasses the function and the policies
    const bad = (cols: string, vals: string) => fails(OWNER, () => db.exec(`insert into public.lead_handoffs (org_id, lead_id, retailer_id, ${cols}, status, pending_reason) values ('${ORG_A}', '${a.l}', '${a.r}', ${vals}, 'pending', 'order_not_decided')`));
    expect((await bad("customer_id, customer_origin", `'${custB}', 'linked'`))?.message).toMatch(/foreign key|violates|permission denied/i);
    await db.exec("reset role");
    expect((await fails(OWNER, () => db.exec(`insert into public.lead_handoffs (org_id, lead_id, retailer_id, customer_id, customer_origin, status, pending_reason) values ('${ORG_A}', '${a.l}', '${a.r}', '${custB}', 'linked', 'pending', 'order_not_decided')`)))?.message).toMatch(/foreign key|violates/i);
    expect((await fails(OWNER, () => db.exec(`insert into public.lead_handoffs (org_id, lead_id, retailer_id, status, pending_reason) values ('${ORG_A}', '${b.l}', '${b.r}', 'pending', 'customer_not_chosen')`)))?.message).toMatch(/foreign key|violates/i);
  });

  it("permissions: owner and staff may hand off; a viewer, an outsider and anon may not; a viewer may read candidates; the table is not directly writable", async () => {
    const { l } = await lead({ business: "Perm" });
    expect((await fails(VIEWER, () => handoff(VIEWER, ORG_A, l)))?.message).toMatch(/not authorized/);
    expect((await fails(OUTSIDER, () => handoff(OUTSIDER, ORG_A, l)))?.message).toMatch(/not authorized/);
    expect((await candidates(VIEWER, ORG_A, l)).lead.id).toBe(l);
    expect((await fails(OUTSIDER, () => candidates(OUTSIDER, ORG_A, l)))?.message).toMatch(/not a member/);
    await db.exec("set role anon");
    await expect(db.query(`select public.complete_lead_handoff('${ORG_A}', '${l}')`)).rejects.toThrow(/permission denied/i);
    await db.exec("reset role");
    expect((await fails(STAFF, () => as(STAFF, () => db.exec(`insert into public.lead_handoffs (org_id, lead_id, retailer_id, status, pending_reason) values ('${ORG_A}', '${l}', (select retailer_id from public.leads where id = '${l}'), 'pending', 'customer_not_chosen')`))))?.message).toMatch(/permission denied/i);
    expect(await count("lead_handoffs", `lead_id = '${l}'`)).toBe(0);
    expect((await handoff(OWNER, ORG_A, l)).handoff.created_by).toBe(OWNER);
    // reading: members see the record, another organisation does not
    expect(await as(VIEWER, async () => (await db.query(`select id from public.lead_handoffs where lead_id = '${l}'`)).rows.length)).toBe(1);
    expect(await as(OWNER_B, async () => (await db.query(`select id from public.lead_handoffs where lead_id = '${l}'`)).rows.length)).toBe(0);
  });

  it("partial failure rolls everything back: a customer created in the same call does not survive a failed order link, and no handoff row or activity is left", async () => {
    const { l, r } = await lead({ business: "Rollback" });
    const ordB = await order({ org: ORG_B });
    const cancelled = await order({ retailer: r, status: "cancelled" });
    const counts = async () => [await count("customers"), await count("orders"), await count("lead_handoffs"), await count("agent_activity")];
    const snapshot = await counts();
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, l, { mode: "create", name: "Ghost Customer", email: "ghost@x.in" }, { mode: "link", id: ordB })))?.message).toMatch(/order does not exist/);
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, l, { mode: "create", name: "Ghost Customer", email: "ghost@x.in" }, { mode: "link", id: cancelled })))?.message).toMatch(/cancelled or returned/);
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, l, { mode: "create", name: "Ghost Customer", email: "ghost@x.in" }, { mode: "create", total: 99999999999 })))?.message).toMatch(/too large/);
    expect((await fails(STAFF, () => handoff(STAFF, ORG_A, l, { mode: "create", name: "   " })))?.message).toMatch(/needs a name/);
    expect(await counts()).toEqual(snapshot);
    expect(await count("customers", `email = 'ghost@x.in'`)).toBe(0);
    // and the call works afterwards, creating exactly one of each
    const ok = await handoff(STAFF, ORG_A, l, { mode: "create", name: "Ghost Customer", email: "ghost@x.in" }, { mode: "create", total: 10 });
    expect(ok.handoff.status).toBe("completed");
    expect(await count("customers", `email = 'ghost@x.in'`)).toBe(1);
  });

  it("a handoff never changes the lead's stage, the normal B-1 rules stay in force afterwards, and the handoff record survives a stage change", async () => {
    const done = await lead({ business: "Done" });
    const res = await handoff(STAFF, ORG_A, done.l, { mode: "create", name: "Done Buyer" }, { mode: "none" });
    expect((await rows(`select stage from public.leads where id = '${done.l}'`))[0].stage).toBe("won");   // the handoff itself left the stage alone
    // B-1 rules apply exactly as before: won -> negotiation is allowed, won -> new is not, lost -> won is not
    expect((await fails(STAFF, () => as(STAFF, () => db.exec(`update public.leads set stage = 'new' where id = '${done.l}'`))))?.message).toMatch(/cannot move from "won" to "new"/);
    expect(await fails(STAFF, () => as(STAFF, () => db.exec(`update public.leads set stage = 'negotiation' where id = '${done.l}'`)))).toBeNull();
    // the completed handoff is preserved and Won status and handoff status are reported separately
    expect((await rows(`select status, voided_at from public.lead_handoffs where id = '${res.handoff.id}'`))[0]).toMatchObject({ status: "completed", voided_at: null });
    const sum = await as(OWNER, async () => (await db.query<{ r: Json }>(`select public.b2b_handoff_summary('${ORG_A}') as r`)).rows[0].r);
    expect(sum.handed_off_not_won).toBeGreaterThanOrEqual(1);
    expect(sum.completed).toBe(await count("lead_handoffs", `org_id = '${ORG_A}' and status = 'completed' and voided_at is null and lead_id in (select id from public.leads where stage = 'won')`));
    // moving back to Won does not create a second handoff: the old one is still the active one
    await as(STAFF, () => db.exec(`update public.leads set stage = 'won' where id = '${done.l}'`));
    const again = await handoff(STAFF, ORG_A, done.l, { mode: "create", name: "Done Buyer" });
    expect(again.outcome).toBe("unchanged");
    expect(await count("lead_handoffs", `lead_id = '${done.l}'`)).toBe(1);
  });

  it("a recorded handoff cannot be edited or deleted, and the linked customer cannot be deleted from under it", async () => {
    const done = await lead({ business: "Frozen" });
    const res = await handoff(STAFF, ORG_A, done.l, { mode: "create", name: "Frozen Buyer" }, { mode: "none" });
    expect((await fails(OWNER, () => db.exec(`update public.lead_handoffs set customer_id = null where id = '${res.handoff.id}'`)))?.message).toMatch(/cannot be changed/);
    expect((await fails(OWNER, () => db.exec(`update public.lead_handoffs set status = 'pending', pending_reason = 'order_not_decided', completed_at = null where id = '${res.handoff.id}'`)))?.message).toMatch(/cannot be changed/);
    expect((await fails(OWNER, () => db.exec(`delete from public.lead_handoffs where id = '${res.handoff.id}'`)))?.message).toMatch(/cannot be deleted/);
    expect((await fails(OWNER, () => db.exec(`delete from public.customers where id = '${res.customer.id}'`)))?.message).toMatch(/foreign key|violates/i);
    // direct writes are not available to ordinary roles at all
    expect(await fails(STAFF, () => as(STAFF, () => db.exec(`update public.lead_handoffs set void_reason = 'x', voided_at = now() where id = '${res.handoff.id}'`)))).not.toBeNull();
  });

  describe("correction (explicit, authorised, auditable, never destructive)", () => {
    const correct = (sub: string, org: string, lead: string, reason: string | null): Promise<Json> =>
      as(sub, async () => (await db.query<{ r: Json }>(`select public.correct_lead_handoff('${org}', '${lead}', ${reason === null ? "null" : q(reason)}) as r`)).rows[0].r);

    it("only an owner or admin can correct, and a written reason is required", async () => {
      const x = await lead({ business: "Corr1" });
      await handoff(STAFF, ORG_A, x.l, { mode: "create", name: "Corr1 Buyer" }, { mode: "none" });
      for (const sub of [STAFF, VIEWER, OUTSIDER, OWNER_B]) expect((await fails(sub, () => correct(sub, ORG_A, x.l, "wrong customer")))?.message, sub).toMatch(/not authorized/);
      for (const bad of [null, "", "   ", "x".repeat(501)]) expect((await fails(OWNER, () => correct(OWNER, ORG_A, x.l, bad)))?.message).toMatch(/written reason/);
      expect(await count("lead_handoffs", `lead_id = '${x.l}' and voided_at is not null`)).toBe(0);
    });

    it("keeps the record, the customer and the order; marks who, when and why; writes an activity row; leaves the lead's stage alone", async () => {
      const x = await lead({ business: "Corr2" });
      const res = await handoff(STAFF, ORG_A, x.l, { mode: "create", name: "Corr2 Buyer", email: "c2@x.in" }, { mode: "create", total: 500 });
      const customers = await count("customers"), orders = await count("orders"), logs = await count("agent_activity", `ref_id = '${x.l}'`);
      const out = await correct(OWNER, ORG_A, x.l, "Linked the wrong buyer");
      expect(out.handoff).toMatchObject({ id: res.handoff.id, void_reason: "Linked the wrong buyer", voided_by: OWNER, customer_id: res.customer.id, order_id: res.order.id, status: "completed" });
      expect(out.handoff.voided_at).toBeTruthy();
      expect(await count("customers")).toBe(customers);
      expect(await count("orders")).toBe(orders);
      expect(await count("lead_handoffs", `id = '${res.handoff.id}'`)).toBe(1);                      // nothing deleted
      expect((await rows(`select stage from public.leads where id = '${x.l}'`))[0].stage).toBe("won");
      const log = await rows(`select action, actor_id from public.agent_activity where ref_id = '${x.l}' order by id`);
      expect(log).toHaveLength(logs + 1);
      expect(log.at(-1)).toMatchObject({ actor_id: OWNER });
      expect(log.at(-1).action).toMatch(/corrected: Linked the wrong buyer/);
    });

    it("a corrected record can never be edited again; a second correction is refused; a lead with no active handoff has nothing to correct", async () => {
      const x = await lead({ business: "Corr3" });
      const res = await handoff(STAFF, ORG_A, x.l, { mode: "create", name: "Corr3 Buyer" }, { mode: "none" });
      await correct(OWNER, ORG_A, x.l, "first");
      expect((await fails(OWNER, () => correct(OWNER, ORG_A, x.l, "second")))?.message).toMatch(/no active handoff/);
      expect((await fails(OWNER, () => db.exec(`update public.lead_handoffs set void_reason = 'rewritten' where id = '${res.handoff.id}'`)))?.message).toMatch(/corrected handoff record cannot be changed/);
      expect((await fails(OWNER, () => db.exec(`delete from public.lead_handoffs where id = '${res.handoff.id}'`)))?.message).toMatch(/cannot be deleted/);
      const bare = await lead({ business: "Corr3b" });
      expect((await fails(OWNER, () => correct(OWNER, ORG_A, bare.l, "nothing")))?.message).toMatch(/no active handoff/);
    });

    it("after a correction the lead can be handed off again to the right customer; the old record stays as history and the freed order can be linked", async () => {
      const x = await lead({ business: "Corr4" });
      const wrong = await customer({ name: "Wrong Buyer" }), right = await customer({ name: "Right Buyer" });
      const ord = await order({ customer: wrong, retailer: x.r });
      await handoff(STAFF, ORG_A, x.l, { mode: "link", id: wrong }, { mode: "link", id: ord });
      expect((await fails(STAFF, () => handoff(STAFF, ORG_A, x.l, { mode: "link", id: right }, { mode: "none" })))?.message).toMatch(/already been handed off/);
      await correct(OWNER, ORG_A, x.l, "Wrong buyer");
      const redo = await handoff(STAFF, ORG_A, x.l, { mode: "link", id: right }, { mode: "none" });
      expect(redo).toMatchObject({ outcome: "created", handoff: { customer_id: right, status: "completed" } });
      expect(await count("lead_handoffs", `lead_id = '${x.l}'`)).toBe(2);                           // history kept
      expect(await count("lead_handoffs", `lead_id = '${x.l}' and voided_at is null`)).toBe(1);
      const cands = await candidates(STAFF, ORG_A, x.l);
      expect(cands.corrections).toHaveLength(1);
      expect(cands.corrections[0]).toMatchObject({ customer_id: wrong, order_id: ord, void_reason: "Wrong buyer" });
      expect(cands.handoff).toMatchObject({ customer_id: right });
      // the freed order may now be linked by another lead of the same retailer
      const other = await lead({ business: "Corr4 other" });
      await db.exec(`set session_replication_role = replica; update public.orders set retailer_id = '${other.r}' where id = '${ord}'; set session_replication_role = origin;`);
      expect((await handoff(STAFF, ORG_A, other.l, { mode: "link", id: wrong }, { mode: "link", id: ord })).handoff.order_id).toBe(ord);
    });

    it("correction is organisation-scoped and shows in the summary", async () => {
      const x = await lead({ business: "Corr5" });
      await handoff(STAFF, ORG_A, x.l, { mode: "create", name: "Corr5 Buyer" }, { mode: "none" });
      expect((await fails(OWNER_B, () => correct(OWNER_B, ORG_B, x.l, "cross org")))?.message).toMatch(/does not exist in this organisation/);
      expect((await fails(OWNER_B, () => correct(OWNER_B, ORG_A, x.l, "cross org")))?.message).toMatch(/not authorized/);
      await correct(OWNER, ORG_A, x.l, "ok");
      const sum = await as(OWNER, async () => (await db.query<{ r: Json }>(`select public.b2b_handoff_summary('${ORG_A}') as r`)).rows[0].r);
      expect(sum.corrected).toBeGreaterThanOrEqual(1);
      expect(sum.awaiting_leads.map((a: Json) => a.lead_id)).toContain(x.l);                             // won, corrected, so awaiting a new handoff
    });
  });

  it("the organisation can still be deleted (the handoff cascades away with it)", async () => {
    const tmp = "dddddddd-0000-0000-0000-000000000004";
    await db.exec(`insert into public.organizations (id, name) values ('${tmp}', 'Temp'); insert into public.memberships (org_id, user_id, role) values ('${tmp}', '${OWNER}', 'owner');`);
    const t = await lead({ org: tmp, business: "T" });
    await db.exec(`set session_replication_role = replica; insert into public.customers (id, org_id, name) values ('${id(3)}', '${tmp}', 'TC'); set session_replication_role = origin;`);
    const tc = (await rows(`select id from public.customers where org_id = '${tmp}'`))[0].id;
    await handoff(OWNER, tmp, t.l, { mode: "link", id: tc }, { mode: "none" });
    // (the existing append-only activity log refuses deletes for every organisation, so its guard is switched off here just to exercise the cascade)
    await db.exec(`alter table public.agent_activity disable trigger user; delete from public.organizations where id = '${tmp}'; alter table public.agent_activity enable trigger user;`);
    expect(await count("lead_handoffs", `org_id = '${tmp}'`)).toBe(0);
  });

  it("summary: won leads split into completed, pending and awaiting; only leads with no handoff are listed as awaiting", async () => {
    await db.exec(`delete from public.organizations where id = '${ORG_B}'`);
    const e = await as(OWNER, async () => (await db.query<{ r: Json }>(`select public.b2b_handoff_summary('${ORG_A}') as r`)).rows[0].r);
    const won = await count("leads", `org_id = '${ORG_A}' and stage = 'won'`);
    expect(e.won_leads).toBe(won);
    expect(e.completed + e.pending + e.awaiting).toBe(won);
    const awaitingRows = await rows(`select l.id from public.leads l where l.org_id = '${ORG_A}' and l.stage = 'won' and not exists (select 1 from public.lead_handoffs h where h.lead_id = l.id and h.voided_at is null)`);
    expect(e.awaiting).toBe(awaitingRows.length);
    expect(e.awaiting_leads.map((x: Json) => x.lead_id).sort()).toEqual(awaitingRows.map((x) => x.id).sort().slice(0, 20));
    expect((await fails(OUTSIDER, () => as(OUTSIDER, () => db.query(`select public.b2b_handoff_summary('${ORG_A}')`))))?.message).toMatch(/not a member/);
  });
});
