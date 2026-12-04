/** B2B won-lead handoff (B-7): concurrency, atomicity, idempotency and isolation against a REAL PostgreSQL server with independent connections.
 *
 *  PGlite is single-connection, so it cannot race anything. This test starts a disposable PostgreSQL (the embedded-postgres package: a real server, listening only on
 *  127.0.0.1, in a temporary directory that is deleted afterwards) and opens many separate client connections, each its own session and transaction.
 *  It never connects to Supabase or any other hosted database.
 *
 *  It needs two packages that are deliberately NOT dependencies of this project (so nothing is added to package.json): `embedded-postgres` and `pg`.
 *  Install them anywhere outside the project and point CHERI_PG_MODULES at that folder:
 *      mkdir <dir> && cd <dir> && npm init -y && npm i embedded-postgres pg
 *      CHERI_PG_MODULES=<dir> npx vitest run tests/b2b-handoff-concurrency.test.ts
 *  Without CHERI_PG_MODULES the whole file is skipped. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const MODULES = process.env.CHERI_PG_MODULES;
const ROUNDS = 8;     // fresh leads per racing scenario, to give the scheduler many chances to interleave
const RACERS = 6;     // simultaneous connections per race

const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "bbbbbbbb-0000-0000-0000-000000000002";
const STAFF_A = "11111111-0000-0000-0000-000000000002";
const OWNER_A = "11111111-0000-0000-0000-000000000001";
const STAFF_B = "22222222-0000-0000-0000-000000000002";
const OWNER_B = "22222222-0000-0000-0000-000000000001";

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
const migration = (n: string) => readFileSync(`supabase/migrations/${n}.sql`, "utf8");
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON returned by the database functions, asserted field by field
interface Client { query(sql: string, values?: unknown[]): Promise<{ rows: Json[] }>; end(): Promise<void> }
type Outcome = { ok: true; r: Json } | { ok: false; message: string; code?: string };

describe.skipIf(!MODULES)("B2B handoff against a real PostgreSQL (independent connections)", () => {
  let server: { stop(): Promise<void> } | null = null;
  let dir = "";
  let connect: () => Promise<Client>;
  let admin: Client;
  const open: Client[] = [];
  let n = 0;
  const id = (k: number) => `${String(k).padStart(8, "0")}-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  const q = (v: string | null) => (v === null ? "null" : `'${v.replace(/'/g, "''")}'`);

  /** A new, independent session acting as one signed-in user (its own backend process, its own transactions). */
  async function actor(sub: string): Promise<Client> {
    const c = await connect(); open.push(c);
    await c.query(`select set_config('request.jwt.sub', '${sub}', false)`);
    await c.query("set role authenticated");
    return c;
  }
  const crew = (sub: string, size = RACERS) => Promise.all(Array.from({ length: size }, () => actor(sub)));
  const rows = async (sql: string) => (await admin.query(sql)).rows;
  const count = async (table: string, where = "true") => Number((await rows(`select count(*)::int n from public.${table} where ${where}`))[0].n);
  const handoffSql = (org: string, lead: string, customer: unknown, order: unknown) =>
    `select public.complete_lead_handoff('${org}', '${lead}', ${customer ? `${q(JSON.stringify(customer))}::jsonb` : "null"}, ${order ? `${q(JSON.stringify(order))}::jsonb` : "null"}) as r`;
  async function run(c: Client, sql: string): Promise<Outcome> {
    try { return { ok: true, r: (await c.query(sql)).rows[0]?.r }; } catch (e) { const x = e as Error & { code?: string }; return { ok: false, message: x.message, code: x.code }; }
  }
  const call = (c: Client, org: string, lead: string, customer: unknown, order: unknown) => run(c, handoffSql(org, lead, customer, order));
  const wins = (o: Outcome[]) => o.filter((x) => x.ok) as Extract<Outcome, { ok: true }>[];
  const losses = (o: Outcome[]) => o.filter((x) => !x.ok) as Extract<Outcome, { ok: false }>[];

  async function lead(o: { org?: string; business?: string; email?: string | null; stage?: string } = {}): Promise<{ r: string; l: string }> {
    const org = o.org ?? ORG_A, r = id(1), l = id(2);
    await admin.query(`set session_replication_role = replica;
      insert into public.retailers (id, org_id, business, contact, email, location) values ('${r}', '${org}', ${q(o.business ?? `Shop ${n}`)}, 'Contact ${n}', ${q(o.email ?? null)}, 'Pune');
      insert into public.leads (id, org_id, retailer_id, stage, score, temperature, source) values ('${l}', '${org}', '${r}', '${o.stage ?? "won"}', 70, 'WARM', 'manual');
      insert into public.lead_stage_history (org_id, lead_id, to_stage) values ('${org}', '${l}', '${o.stage ?? "won"}');
      set session_replication_role = origin;`);
    return { r, l };
  }
  async function customer(org = ORG_A, email: string | null = null): Promise<string> {
    const c = id(3);
    await admin.query(`insert into public.customers (id, org_id, name, email) values ('${c}', '${org}', 'Cust ${n}', ${q(email)})`);
    return c;
  }
  async function order(o: { org?: string; retailer?: string | null; customer?: string | null; status?: string; total?: number }): Promise<string> {
    const oid = id(4);
    await admin.query(`insert into public.orders (id, org_id, customer_id, retailer_id, channel, status, total) values ('${oid}', '${o.org ?? ORG_A}', ${q(o.customer ?? null)}, ${q(o.retailer ?? null)}, 'b2b', '${o.status ?? "new"}', ${o.total ?? 1000})`);
    return oid;
  }
  /** Counts of everything a handoff can write for one lead, read by an independent superuser connection. */
  const footprint = async (l: string) => ({
    handoffs: await count("lead_handoffs", `lead_id = '${l}'`),
    active: await count("lead_handoffs", `lead_id = '${l}' and voided_at is null`),
    activity: await count("agent_activity", `ref_id = '${l}'`),
  });

  beforeAll(async () => {
    const req = createRequire(join(MODULES as string, "package.json"));
    const EmbeddedPostgres = (req("embedded-postgres") as { default?: unknown }).default ?? req("embedded-postgres");
    const { Client: PgClient } = req("pg") as { Client: new (o: Record<string, unknown>) => Client & { connect(): Promise<void> } };
    dir = mkdtempSync(join(tmpdir(), "cheri-pg-"));
    const port = 54000 + Math.floor(Math.random() * 900);
    const srv = new (EmbeddedPostgres as new (o: Record<string, unknown>) => { initialise(): Promise<void>; start(): Promise<void>; stop(): Promise<void>; createDatabase(n: string): Promise<void> })(
      { databaseDir: dir, user: "postgres", password: "local-test-only", port, persistent: false, initdbFlags: ["--encoding=UTF8"], postgresFlags: ["-c", "max_connections=600"], onLog: () => undefined, onError: () => undefined });
    await srv.initialise(); await srv.start(); await srv.createDatabase("handoff");
    server = srv;
    connect = async () => { const c = new PgClient({ host: "127.0.0.1", port, user: "postgres", password: "local-test-only", database: "handoff", max: 1 }); await c.connect(); return c; };
    admin = await connect(); open.push(admin);
    await admin.query(stub);
    for (const m of ["20261101000000_foundation", "20261104000000_security_hardening", "20261113000000_product_description_image", "20261114000000_b2c_enquiries", "20261115000000_b2b_lead_integrity", "20261116000000_b2b_lead_tasks", "20261117000000_b2b_lead_activities", "20261119000000_b2b_won_handoff", "20261121000000_customer_identity"])
      await admin.query(migration(m));
    await admin.query(`
      insert into auth.users (id, raw_user_meta_data) values ('${OWNER_A}','{}'),('${STAFF_A}','{}'),('${OWNER_B}','{}'),('${STAFF_B}','{}');
      insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B');
      insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER_A}','owner'),('${ORG_A}','${STAFF_A}','staff'),('${ORG_B}','${OWNER_B}','owner'),('${ORG_B}','${STAFF_B}','staff');`);
  }, 120000);

  afterEach(async () => {                                        // every racer connection is closed after each test, so the server never runs out of sessions
    const racers = open.splice(0).filter((c) => c !== admin);
    open.push(admin);
    await Promise.all(racers.map((c) => c.end().catch(() => undefined)));
  });

  afterAll(async () => {
    for (const c of open) { try { await c.end(); } catch { /* already closed */ } }
    if (server) await server.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }, 60000);

  it("is a real, separate PostgreSQL server with truly independent sessions", async () => {
    const [a, b] = await crew(STAFF_A, 2);
    const pids = [(await a.query("select pg_backend_pid() p")).rows[0].p, (await b.query("select pg_backend_pid() p")).rows[0].p];
    expect(new Set(pids).size).toBe(2);
    expect((await admin.query("select version() v")).rows[0].v).toMatch(/PostgreSQL/);
    expect((await admin.query("select inet_server_addr()::text a")).rows[0].a).toMatch(/127\.0\.0\.1/);   // local only
  });

  it("1. simultaneous identical handoffs for one lead: exactly one writes, the rest return the same record; one customer, one order, one handoff, one activity row", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { l } = await lead({ business: `Race1-${round}` });
      const racers = await crew(STAFF_A);
      const customerArg = { mode: "create", name: `Race1 Buyer ${round}`, email: `race1-${round}@x.in` }, orderArg = { mode: "create", total: 1500 };
      const out = await Promise.all(racers.map((c) => call(c, ORG_A, l, customerArg, orderArg)));
      expect(losses(out).map((x) => x.message), `round ${round}`).toEqual([]);
      const outcomes = wins(out).map((x) => x.r.outcome).sort();
      expect(outcomes.filter((o) => o === "created"), `round ${round}`).toHaveLength(1);
      expect(outcomes.filter((o) => o === "unchanged")).toHaveLength(RACERS - 1);
      expect(new Set(wins(out).map((x) => x.r.handoff.id)).size).toBe(1);
      expect(new Set(wins(out).map((x) => x.r.customer.id)).size).toBe(1);
      expect(new Set(wins(out).map((x) => x.r.order.id)).size).toBe(1);
      expect(await footprint(l)).toEqual({ handoffs: 1, active: 1, activity: 1 });
      expect(await count("customers", `email = 'race1-${round}@x.in'`)).toBe(1);
      expect(await count("orders", `retailer_id = (select retailer_id from public.leads where id = '${l}')`)).toBe(1);
    }
  }, 120000);

  it("2. different customer links racing for one lead: exactly one wins, the others are refused, the record names the winner and nothing else is written", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { l } = await lead({ business: `Race2-${round}` });
      const customers = await Promise.all(Array.from({ length: RACERS }, () => customer()));
      const racers = await crew(STAFF_A);
      const out = await Promise.all(racers.map((c, i) => call(c, ORG_A, l, { mode: "link", id: customers[i] }, { mode: "none" })));
      expect(wins(out), `round ${round}`).toHaveLength(1);
      expect(losses(out)).toHaveLength(RACERS - 1);
      for (const x of losses(out)) expect(x.message).toMatch(/already been handed off/);
      const winner = wins(out)[0].r.handoff.customer_id;
      expect(customers).toContain(winner);
      expect((await rows(`select customer_id from public.lead_handoffs where lead_id = '${l}'`)).map((x) => x.customer_id)).toEqual([winner]);
      expect(await footprint(l)).toEqual({ handoffs: 1, active: 1, activity: 1 });
    }
  }, 120000);

  it("3. different order links racing for one lead: exactly one wins; and one order raced by two different leads is linked at most once", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { l, r } = await lead({ business: `Race3-${round}` });
      const cust = await customer();
      const orders = await Promise.all(Array.from({ length: RACERS }, () => order({ retailer: r })));
      const racers = await crew(STAFF_A);
      const out = await Promise.all(racers.map((c, i) => call(c, ORG_A, l, { mode: "link", id: cust }, { mode: "link", id: orders[i] })));
      expect(wins(out), `round ${round}`).toHaveLength(1);
      expect(losses(out)).toHaveLength(RACERS - 1);
      for (const x of losses(out)) expect(x.message).toMatch(/already been handed off/);
      expect(await footprint(l)).toEqual({ handoffs: 1, active: 1, activity: 1 });
      expect(await count("lead_handoffs", `lead_id = '${l}' and order_id is not null`)).toBe(1);
    }
    for (let round = 0; round < ROUNDS; round++) {                       // the same order, two leads of the same retailer
      const first = await lead({ business: `Race3b-${round}` });
      const second = id(2);
      await admin.query(`set session_replication_role = replica; insert into public.leads (id, org_id, retailer_id, stage) values ('${second}', '${ORG_A}', '${first.r}', 'won'); set session_replication_role = origin;`);
      const cust = await customer(), shared = await order({ retailer: first.r });
      const [a, b] = await crew(STAFF_A, 2);
      const out = await Promise.all([call(a, ORG_A, first.l, { mode: "link", id: cust }, { mode: "link", id: shared }), call(b, ORG_A, second, { mode: "link", id: cust }, { mode: "link", id: shared })]);
      expect(wins(out), `round ${round}`).toHaveLength(1);
      expect(losses(out)[0].message).toMatch(/already linked/);
      expect(await count("lead_handoffs", `order_id = '${shared}' and voided_at is null`)).toBe(1);
    }
  }, 120000);

  it("4. valid and invalid requests racing: the valid one completes, every invalid one fails whole, and no customer, order or handoff is left behind by a failure", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { l, r } = await lead({ business: `Race4-${round}` });
      const otherOrgOrder = await order({ org: ORG_B });
      const cancelled = await order({ retailer: r, status: "cancelled" });
      const requests: [unknown, unknown, RegExp | null][] = [
        [{ mode: "create", name: `Ghost-A-${round}`, email: `ghosta-${round}@x.in` }, { mode: "link", id: otherOrgOrder }, /order does not exist/],           // creates a customer, then fails
        [{ mode: "create", name: `Ghost-B-${round}`, email: `ghostb-${round}@x.in` }, { mode: "link", id: cancelled }, /cancelled or returned/],               // creates a customer, then fails
        [{ mode: "create", name: `Ghost-C-${round}`, email: `ghostc-${round}@x.in` }, { mode: "create", total: 99999999999 }, /too large/],                   // creates a customer, then fails
        [{ mode: "create", name: "   " }, { mode: "none" }, /needs a name/],
        [{ mode: "link", id: id(3) }, { mode: "none" }, /customer does not exist/],
        [{ mode: "create", name: `Valid-${round}`, email: `valid-${round}@x.in` }, { mode: "create", total: 250 }, null],                                   // the one valid request
      ];
      if (round === 0) {                                                              // alone (no race) each invalid request fails with its own specific error and leaves nothing behind
        const solo = await actor(STAFF_A);
        for (const [c, o, err] of requests) if (err) { const x = await call(solo, ORG_A, l, c, o); expect(!x.ok && x.message).toMatch(err); }
        expect(await count("customers", "name like 'Ghost-%'")).toBe(0);
        expect(await footprint(l)).toEqual({ handoffs: 0, active: 0, activity: 0 });
      }
      const racers = await crew(STAFF_A, requests.length);
      const out = await Promise.all(requests.map(([c, o], i) => call(racers[i], ORG_A, l, c, o)));
      requests.forEach(([, , err], i) => {
        // an invalid request fails with its own error, or, when the valid request committed first, with the lead's "already handed off" refusal; either way it fails and writes nothing
        if (err) { expect(out[i].ok, `round ${round} request ${i}: ${JSON.stringify(out[i])}`).toBe(false); expect((out[i] as { message: string }).message).toMatch(new RegExp(`${err.source}|already been handed off`)); }
        else expect(out[i].ok, `valid request: ${JSON.stringify(out[i])}`).toBe(true);
      });
      expect(await count("customers", `name like 'Ghost-%-${round}'`)).toBe(0);                  // customers created by failed calls were rolled back
      expect(await count("customers", `email = 'valid-${round}@x.in'`)).toBe(1);
      expect(await count("orders", `retailer_id = '${r}' and status = 'new'`)).toBe(1);
      expect(await footprint(l)).toEqual({ handoffs: 1, active: 1, activity: 1 });
      expect((await rows(`select status from public.lead_handoffs where lead_id = '${l}'`))[0].status).toBe("completed");
    }
  }, 120000);

  it("5. rollback after customer creation: a client-side ROLLBACK, a failing statement after the customer insert and a dropped connection all leave nothing; uncommitted work is invisible to other sessions", async () => {
    const { l, r } = await lead({ business: "Rollback" });
    const a = await actor(STAFF_A);
    await a.query("begin");
    const made = await call(a, ORG_A, l, { mode: "create", name: "Never Saved", email: "never@x.in" }, { mode: "create", total: 10 });
    expect(made.ok).toBe(true);
    expect(await count("customers", "email = 'never@x.in'")).toBe(0);                            // isolation: not visible to another session before commit
    expect(await footprint(l)).toEqual({ handoffs: 0, active: 0, activity: 0 });
    await a.query("rollback");
    expect(await count("customers", "email = 'never@x.in'")).toBe(0);
    expect(await count("orders", `retailer_id = '${r}'`)).toBe(0);
    expect(await footprint(l)).toEqual({ handoffs: 0, active: 0, activity: 0 });
    // a statement that fails after the customer was inserted rolls back the customer inside an open transaction too
    await a.query("begin");
    const failed = await call(a, ORG_A, l, { mode: "create", name: "Half Done", email: "half@x.in" }, { mode: "link", id: await order({ org: ORG_B }) });
    expect(failed.ok).toBe(false);
    await a.query("rollback");
    expect(await count("customers", "email = 'half@x.in'")).toBe(0);
    // a connection that dies mid-transaction rolls back
    const dying = await actor(STAFF_A);
    await dying.query("begin");
    await call(dying, ORG_A, l, { mode: "create", name: "Lost Connection", email: "lost@x.in" }, { mode: "create", total: 5 });
    await dying.end();
    for (let i = 0; i < 20 && (await count("customers", "email = 'lost@x.in'")) > 0; i++) await new Promise((res) => setTimeout(res, 100));
    expect(await count("customers", "email = 'lost@x.in'")).toBe(0);
    expect(await footprint(l)).toEqual({ handoffs: 0, active: 0, activity: 0 });
    // and the same lead is still fully usable afterwards, writing exactly one of each
    const ok = await call(await actor(STAFF_A), ORG_A, l, { mode: "create", name: "Real Buyer", email: "real@x.in" }, { mode: "create", total: 10 });
    expect(ok.ok && ok.r.outcome).toBe("created");
    expect(await footprint(l)).toEqual({ handoffs: 1, active: 1, activity: 1 });
  }, 60000);

  it("blocking is real: a second handoff waits for the first one's open transaction (it is queued on the lead lock, not racing past it) and then returns the same record", async () => {
    const { l } = await lead({ business: "Blocking" });
    const [first, second] = await crew(STAFF_A, 2);
    await first.query("begin");
    const created = await call(first, ORG_A, l, { mode: "create", name: "Blocking Buyer", email: "blocking@x.in" }, { mode: "none" });
    expect(created.ok && created.r.outcome).toBe("created");
    const pending = call(second, ORG_A, l, { mode: "create", name: "Blocking Buyer", email: "blocking@x.in" }, { mode: "none" });
    let waiting = false;
    for (let i = 0; i < 50 && !waiting; i++) {
      await new Promise((res) => setTimeout(res, 50));
      waiting = (await rows("select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like '%complete_lead_handoff%'")).length > 0;
    }
    expect(waiting).toBe(true);                                       // the second session is blocked on a lock held by the first
    await first.query("commit");
    const after = await pending;
    expect(after.ok && after.r.outcome).toBe("unchanged");
    expect(after.ok && after.r.handoff.id).toBe(created.ok && created.r.handoff.id);
    expect(await footprint(l)).toEqual({ handoffs: 1, active: 1, activity: 1 });
  }, 30000);

  it("6. retries after a completed handoff, sequential and concurrent, change nothing: no new customer, order, handoff or activity row, and a different request is refused", async () => {
    const { l } = await lead({ business: "Retry" });
    const customerArg = { mode: "create", name: "Retry Buyer", email: "retry@x.in" }, orderArg = { mode: "create", total: 321 };
    const first = await call(await actor(STAFF_A), ORG_A, l, customerArg, orderArg);
    expect(first.ok && first.r.outcome).toBe("created");
    const snapshot = { ...(await footprint(l)), customers: await count("customers"), orders: await count("orders") };
    for (let i = 0; i < 3; i++) { const again = await call(await actor(STAFF_A), ORG_A, l, customerArg, orderArg); expect(again.ok && again.r.outcome).toBe("unchanged"); }
    const racers = await crew(STAFF_A);
    const out = await Promise.all(racers.map((c, i) => call(c, ORG_A, l, i % 2 ? customerArg : { mode: "link", id: first.ok ? first.r.customer.id : "" }, i % 3 ? orderArg : { mode: "link", id: first.ok ? first.r.order.id : "" })));
    expect(losses(out).map((x) => x.message)).toEqual([]);
    expect(wins(out).every((x) => x.r.outcome === "unchanged")).toBe(true);
    const different = await call(await actor(STAFF_A), ORG_A, l, { mode: "link", id: await customer() }, { mode: "none" });
    expect(!different.ok && different.message).toMatch(/already been handed off/);
    expect({ ...(await footprint(l)), customers: await count("customers"), orders: await count("orders") }).toEqual({ ...snapshot, customers: snapshot.customers + 1 });   // +1 only for the customer this test itself created for the refused request
  }, 60000);

  it("7. cross-organisation attempts racing with legitimate ones: nothing crosses, every organisation's data is only its own", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const a = await lead({ org: ORG_A, business: `XA-${round}` }), b = await lead({ org: ORG_B, business: `XB-${round}` });
      const custA = await customer(ORG_A, `xa-${round}@x.in`), custB = await customer(ORG_B, `xb-${round}@x.in`), ordB = await order({ org: ORG_B, retailer: b.r });
      const [sa1, sa2, sa3, sb1, sb2, sb3] = await Promise.all([actor(STAFF_A), actor(STAFF_A), actor(STAFF_A), actor(STAFF_B), actor(STAFF_B), actor(STAFF_B)]);
      const out = await Promise.all([
        call(sa1, ORG_A, a.l, { mode: "create", name: `XA Buyer ${round}`, email: `xa-new-${round}@x.in` }, { mode: "create", total: 100 }),    // legitimate, org A
        call(sb1, ORG_B, b.l, { mode: "create", name: `XB Buyer ${round}`, email: `xb-new-${round}@x.in` }, { mode: "create", total: 200 }),    // legitimate, org B
        call(sa2, ORG_A, b.l, { mode: "link", id: custA }, { mode: "none" }),                                                                       // org A user, org B lead
        call(sb2, ORG_B, a.l, { mode: "link", id: custB }, { mode: "none" }),                                                                       // org B user, org A lead
        call(sa3, ORG_B, b.l, { mode: "link", id: custB }, { mode: "none" }),                                                                       // org A user claiming org B
        call(sb3, ORG_A, a.l, { mode: "link", id: custA }, { mode: "none" }),                                                                       // org B user claiming org A
        call(sa2, ORG_A, a.l, { mode: "link", id: custB }, { mode: "link", id: ordB }),                                                              // org A lead with org B customer and order
      ]);
      expect(out[0].ok && out[1].ok, `round ${round}`).toBe(true);
      for (const i of [2, 3, 4, 5]) expect(out[i].ok, `round ${round} #${i}`).toBe(false);
      expect(((out[4] as { message: string }).message)).toMatch(/not authorized/);
      expect(((out[5] as { message: string }).message)).toMatch(/not authorized/);
      expect((out[6] as { ok: boolean }).ok).toBe(false);
      // an organisation never holds a record of the other
      expect(await count("lead_handoffs", `org_id = '${ORG_A}' and lead_id = '${b.l}'`)).toBe(0);
      expect(await count("lead_handoffs", `org_id = '${ORG_B}' and lead_id = '${a.l}'`)).toBe(0);
      expect(await rows(`select 1 from public.lead_handoffs h join public.customers c on c.id = h.customer_id where h.org_id <> c.org_id`)).toEqual([]);
      expect(await rows(`select 1 from public.lead_handoffs h join public.orders o on o.id = h.order_id where h.org_id <> o.org_id`)).toEqual([]);
      expect(await footprint(a.l)).toMatchObject({ handoffs: 1, active: 1, activity: 1 });                 // only the legitimate call wrote (a possibly-winning raced "link" is checked above as refused)
      expect(await footprint(b.l)).toMatchObject({ handoffs: 1, active: 1, activity: 1 });
    }
  }, 120000);

  it("8. duplicate customers cannot be created by two different leads at the same moment: same email, same phone and same name+city races all produce exactly one customer", async () => {
    const variants: { name: string; fields: (r: number) => Record<string, string> }[] = [
      { name: "email", fields: (r) => ({ email: `dup-email-${r}@x.in` }) },
      { name: "phone", fields: (r) => ({ phone: `+91 98${String(r).padStart(2, "0")}1-23456` }) },
      { name: "name and city", fields: (r) => ({ city: "Pune", name: `Dup Person ${r}` }) },
    ];
    for (const v of variants) {
      for (let round = 0; round < ROUNDS; round++) {
        const leads = await Promise.all(Array.from({ length: RACERS }, (_, i) => lead({ business: `Dup-${v.name}-${round}-${i}` })));
        const racers = await crew(STAFF_A);
        const f = v.fields(round);
        const out = await Promise.all(racers.map((c, i) => call(c, ORG_A, leads[i].l, { mode: "create", name: f.name ?? `Dup Buyer ${v.name} ${round}`, ...f }, { mode: "none" })));
        expect(wins(out), `${v.name} round ${round}: ${JSON.stringify(out.map((x) => (x.ok ? "ok" : x.message)))}`).toHaveLength(1);
        for (const x of losses(out)) expect(x.message).toMatch(/matching customer already exists/);
        const where = f.email ? `email = '${f.email}'` : f.phone ? `phone = '${f.phone}'` : `name = '${f.name}'`;
        expect(await count("customers", where), `${v.name} round ${round}`).toBe(1);
      }
    }
  }, 180000);

  it("9. a correction racing a handoff on the same lead is serialised; correction racing correction corrects once; history is never lost", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { l } = await lead({ business: `Race9-${round}` });
      const done = await call(await actor(STAFF_A), ORG_A, l, { mode: "create", name: `Race9 ${round}`, email: `race9-${round}@x.in` }, { mode: "none" });
      expect(done.ok).toBe(true);
      const owners = await crew(OWNER_A, 4);
      const out = await Promise.all(owners.map((c, i) => run(c, `select public.correct_lead_handoff('${ORG_A}', '${l}', 'racing correction ${i}') as r`)));
      expect(wins(out), `round ${round}`).toHaveLength(1);
      for (const x of losses(out)) expect(x.message).toMatch(/no active handoff/);
      expect(await footprint(l)).toEqual({ handoffs: 1, active: 0, activity: 2 });                          // the record is kept, voided once, and logged once
    }
    const { l } = await lead({ business: "Race9-mixed" });
    await call(await actor(STAFF_A), ORG_A, l, { mode: "create", name: "Mixed", email: "mixed9@x.in" }, { mode: "none" });
    const [o1, s1, s2] = await Promise.all([actor(OWNER_A), actor(STAFF_A), actor(STAFF_A)]);
    const out = await Promise.all([run(o1, `select public.correct_lead_handoff('${ORG_A}', '${l}', 'wrong') as r`), call(s1, ORG_A, l, { mode: "create", name: "Mixed", email: "mixed9@x.in" }, { mode: "none" }), call(s2, ORG_A, l, { mode: "create", name: "Mixed2", email: "mixed9b@x.in" }, { mode: "none" })]);
    expect(out[0].ok).toBe(true);
    const f = await footprint(l);
    expect(f.handoffs).toBeGreaterThanOrEqual(1);
    expect(f.active).toBeLessThanOrEqual(1);                                                               // never two active handoffs for one lead, whatever the order
    expect(await count("lead_handoffs", `lead_id = '${l}' and voided_at is not null`)).toBe(1);
  }, 120000);

  it("no duplicates anywhere after all of the above: one active handoff per lead and per order, no orphaned or cross-organisation links, one activity row per write", async () => {
    expect(await rows("select org_id, lead_id, count(*) from public.lead_handoffs where voided_at is null group by 1, 2 having count(*) > 1")).toEqual([]);
    expect(await rows("select org_id, order_id, count(*) from public.lead_handoffs where voided_at is null and order_id is not null group by 1, 2 having count(*) > 1")).toEqual([]);
    expect(await rows("select 1 from public.lead_handoffs h left join public.customers c on c.org_id = h.org_id and c.id = h.customer_id where h.customer_id is not null and c.id is null")).toEqual([]);
    expect(await rows("select 1 from public.lead_handoffs h left join public.orders o on o.org_id = h.org_id and o.id = h.order_id where h.order_id is not null and o.id is null")).toEqual([]);
    expect(await rows("select 1 from public.lead_handoffs where status = 'completed' and (customer_id is null or order_origin is null)")).toEqual([]);
    // every created order belongs to the retailer of the lead that created it, as a new B2B order
    expect(await rows(`select 1 from public.lead_handoffs h join public.leads l on l.org_id = h.org_id and l.id = h.lead_id join public.orders o on o.org_id = h.org_id and o.id = h.order_id
                       where h.order_origin = 'created' and (o.retailer_id <> l.retailer_id or o.channel <> 'b2b' or o.status <> 'new' or o.customer_id is distinct from h.customer_id)`)).toEqual([]);
    // activity rows: exactly one per handoff write (create, or each update) plus one per correction, never more rows than handoffs allow
    expect(await rows(`select l.id from public.leads l where l.org_id in ('${ORG_A}', '${ORG_B}') and (select count(*) from public.agent_activity a where a.ref_id = l.id)
                       > (select count(*) from public.lead_handoffs h where h.lead_id = l.id) * 2`)).toEqual([]);
  });
});
