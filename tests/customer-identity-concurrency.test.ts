/** Customer identity under truly simultaneous connections, against a REAL PostgreSQL server (the migrations as real SQL, nothing mocked, nothing hosted).
 *
 *  PGlite cannot race anything, so this starts a disposable PostgreSQL (the embedded-postgres package on 127.0.0.1, in a temporary directory deleted afterwards)
 *  and opens many separate client sessions, each its own backend process and transaction. It needs two packages that are deliberately NOT project dependencies:
 *      mkdir <dir> && cd <dir> && npm init -y && npm i embedded-postgres pg
 *      CHERI_PG_MODULES=<dir> npx vitest run tests/customer-identity-concurrency.test.ts
 *  Without CHERI_PG_MODULES the whole file is skipped (and says so in the report). */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const MODULES = process.env.CHERI_PG_MODULES;
const RACERS = 6;
const ROUNDS = 6;

const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "bbbbbbbb-0000-0000-0000-000000000002";
const OWNER_A = "11111111-0000-0000-0000-000000000001";
const STAFF_A = "11111111-0000-0000-0000-000000000002";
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
const CHAIN = ["20261101000000_foundation", "20261104000000_security_hardening", "20261113000000_product_description_image", "20261114000000_b2c_enquiries", "20261115000000_b2b_lead_integrity", "20261116000000_b2b_lead_tasks", "20261117000000_b2b_lead_activities", "20261119000000_b2b_won_handoff", "20261120000000_b2c_reliability", "20261121000000_customer_identity"];
const migration = (n: string) => readFileSync(`supabase/migrations/${n}.sql`, "utf8");
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON returned by the database functions, asserted field by field
interface Client { query(sql: string): Promise<{ rows: Json[] }>; end(): Promise<void> }
type Outcome = { ok: true; r: Json } | { ok: false; message: string; code?: string; detail?: string };

describe.skipIf(!MODULES)("customer identity against a real PostgreSQL (independent connections)", () => {
  let server: { stop(): Promise<void> } | null = null;
  let dir = "";
  let connect: () => Promise<Client>;
  let admin: Client;
  const open: Client[] = [];
  let n = 0, seq = 0;
  const id = (k = 1) => `0000000${k}-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  const q = (v: string | null) => (v === null ? "null" : `'${v.replace(/'/g, "''")}'`);
  const uniq = () => `${++seq}${Math.random().toString(36).slice(2, 7)}`;

  async function actor(sub: string): Promise<Client> {
    const c = await connect(); open.push(c);
    await c.query(`select set_config('request.jwt.sub', '${sub}', false)`);
    await c.query("set role authenticated");
    return c;
  }
  const crew = (sub: string, size = RACERS) => Promise.all(Array.from({ length: size }, () => actor(sub)));
  const rows = async (sql: string) => (await admin.query(sql)).rows;
  const count = async (where: string) => Number((await rows(`select count(*)::int n from public.customers where ${where}`))[0].n);
  async function run(c: Client, sql: string): Promise<Outcome> {
    try { return { ok: true, r: (await c.query(sql)).rows[0]?.r }; } catch (e) { const x = e as Error & { code?: string; detail?: string }; return { ok: false, message: x.message, code: x.code, detail: x.detail }; }
  }
  const wins = (o: Outcome[]) => o.filter((x) => x.ok) as Extract<Outcome, { ok: true }>[];
  const losses = (o: Outcome[]) => o.filter((x) => !x.ok) as Extract<Outcome, { ok: false }>[];
  const insert = (org: string, c: { name?: string; email?: string | null; phone?: string | null; instagram?: string | null }) =>
    `insert into public.customers (org_id, name, email, phone, instagram) values ('${org}', ${q(c.name ?? `Racer ${uniq()}`)}, ${q(c.email ?? null)}, ${q(c.phone ?? null)}, ${q(c.instagram ?? null)}) returning id as r`;
  const enquiry = (customer: Record<string, string>) =>
    `select public.create_b2c_enquiry('${ORG_A}', 'instagram', null, null, 's', 'race ${uniq()}', ${q(JSON.stringify(customer))}::jsonb) as r`;
  async function lead(): Promise<string> {
    const r = id(1), l = id(2);
    await admin.query(`set session_replication_role = replica;
      insert into public.retailers (id, org_id, business, contact, location) values ('${r}', '${ORG_A}', 'Shop ${uniq()}', 'Contact', 'Pune');
      insert into public.leads (id, org_id, retailer_id, stage, score, temperature, source) values ('${l}', '${ORG_A}', '${r}', 'won', 70, 'WARM', 'manual');
      insert into public.lead_stage_history (org_id, lead_id, to_stage) values ('${ORG_A}', '${l}', 'won');
      set session_replication_role = origin;`);
    return l;
  }
  const handoff = (lead: string, customer: Record<string, string>) =>
    `select public.complete_lead_handoff('${ORG_A}', '${lead}', ${q(JSON.stringify({ mode: "create", ...customer }))}::jsonb, ${q(JSON.stringify({ mode: "none" }))}::jsonb) as r`;
  const isIdentityConflict = (x: Extract<Outcome, { ok: false }>) => x.code === "23505" && /customers_identity/.test(`${x.detail} ${x.message}`);
  const isHandoffRefusal = (x: Extract<Outcome, { ok: false }>) => x.code === "P0001" && /matching customer already exists/.test(x.message);
  /** No two customers of any organisation share a strong key, whatever happened. */
  async function expectNoDuplicates(org = ORG_A) {
    const r = (await rows(`select public.customer_duplicate_groups('${org}') r`))[0].r;
    expect(r.groups, JSON.stringify(r.groups)).toEqual([]);
  }

  beforeAll(async () => {
    const req = createRequire(join(MODULES as string, "package.json"));
    const EmbeddedPostgres = (req("embedded-postgres") as { default?: unknown }).default ?? req("embedded-postgres");
    const { Client: PgClient } = req("pg") as { Client: new (o: Record<string, unknown>) => Client & { connect(): Promise<void> } };
    type Srv = { initialise(): Promise<void>; start(): Promise<void>; stop(): Promise<void>; createDatabase(n: string): Promise<void> };
    let port = 0, srv: Srv | null = null;
    for (let attempt = 0; attempt < 6 && !srv; attempt++) {
      dir = mkdtempSync(join(tmpdir(), "cheri-identity-pg-"));
      port = 54000 + Math.floor(Math.random() * 900);
      const candidate = new (EmbeddedPostgres as new (o: Record<string, unknown>) => Srv)(
        { databaseDir: dir, user: "postgres", password: "local-test-only", port, persistent: false, initdbFlags: ["--encoding=UTF8"], postgresFlags: ["-c", "max_connections=600"], onLog: () => undefined, onError: () => undefined });
      try { await candidate.initialise(); await candidate.start(); await candidate.createDatabase("identity"); srv = candidate; }
      catch { try { await candidate.stop(); } catch { /* never started */ } rmSync(dir, { recursive: true, force: true }); }
    }
    if (!srv) throw new Error("could not start a local PostgreSQL on any of 6 random ports");
    server = srv;
    connect = async () => { const c = new PgClient({ host: "127.0.0.1", port, user: "postgres", password: "local-test-only", database: "identity", max: 1 }); await c.connect(); return c; };
    admin = await connect(); open.push(admin);
    await admin.query(stub);
    for (const m of CHAIN) await admin.query(migration(m));
    await admin.query(`
      insert into auth.users (id, raw_user_meta_data) values ('${OWNER_A}','{}'),('${STAFF_A}','{}'),('${OWNER_B}','{}');
      insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B');
      insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER_A}','owner'),('${ORG_A}','${STAFF_A}','staff'),('${ORG_B}','${OWNER_B}','owner');`);
  }, 120000);

  afterEach(async () => {
    const racers = open.splice(0).filter((c) => c !== admin);
    open.push(admin);
    await Promise.all(racers.map((c) => c.end().catch(() => undefined)));
  });
  afterAll(async () => {
    for (const c of open) { try { await c.end(); } catch { /* already closed */ } }
    if (server) await server.stop();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); // Windows can hold the folder briefly after the server stops
  }, 60000);

  it("is a real, separate PostgreSQL server with truly independent sessions", async () => {
    const [a, b] = await crew(STAFF_A, 2);
    expect(new Set([(await a.query("select pg_backend_pid() p")).rows[0].p, (await b.query("select pg_backend_pid() p")).rows[0].p]).size).toBe(2);
    expect((await admin.query("select inet_server_addr()::text a")).rows[0].a).toMatch(/127\.0\.0\.1/);
  });

  it("CRM / CSV path: simultaneous inserts of the same email (any spelling) create exactly one customer; every other gets the typed conflict", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const base = `crm${round}-${uniq()}@example.com`;
      const spell = [base, base.toUpperCase(), ` ${base} `, base, base.replace("crm", "CRM"), base];
      const racers = await crew(STAFF_A);
      const out = await Promise.all(racers.map((c, i) => run(c, insert(ORG_A, { email: spell[i] }))));
      expect(wins(out), JSON.stringify(out)).toHaveLength(1);
      for (const x of losses(out)) expect(isIdentityConflict(x), JSON.stringify(x)).toBe(true);
      expect(await count(`org_id = '${ORG_A}' and lower(btrim(email)) = '${base}'`)).toBe(1);
    }
  }, 180000);

  it("the same phone (same country code, different spellings) and the same Instagram handle are each one customer", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const tail = String(7000000000 + Math.floor(Math.random() * 999999999)).slice(-10).replace(/^(\d)\1+/, "7$1");
      const phones = [`+91${tail}`, `+91 ${tail}`, `0091${tail}`, `(+91) ${tail}`, `+91-${tail}`, `+91 ${tail.slice(0, 5)} ${tail.slice(5)}`];
      const racers = await crew(STAFF_A);
      const p = await Promise.all(racers.map((c, i) => run(c, insert(ORG_A, { phone: phones[i] }))));
      expect(wins(p), JSON.stringify(p)).toHaveLength(1);
      for (const x of losses(p)) expect(isIdentityConflict(x)).toBe(true);
      const handle = `ig.race.${round}.${uniq()}`;
      const racers2 = await crew(STAFF_A);
      const h = await Promise.all(racers2.map((c, i) => run(c, insert(ORG_A, { instagram: i % 2 ? `@${handle}` : handle.toUpperCase() }))));
      expect(wins(h)).toHaveLength(1);
      for (const x of losses(h)) expect(isIdentityConflict(x)).toBe(true);
    }
  }, 180000);

  it("across all paths at once (B2C intake, CRM insert, B2B handoff) the same person is one customer, and no request errors in any other way", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const email = `mixed${round}-${uniq()}@example.com`;
      const leads = [await lead(), await lead()];
      const racers = await crew(STAFF_A, 6);
      const out = await Promise.all([
        run(racers[0], enquiry({ name: "Via B2C 1", email })),
        run(racers[1], enquiry({ name: "Via B2C 2", email: email.toUpperCase() })),
        run(racers[2], insert(ORG_A, { email })),
        run(racers[3], insert(ORG_A, { email: ` ${email}` })),
        run(racers[4], handoff(leads[0], { name: "Via handoff 1", email })),
        run(racers[5], handoff(leads[1], { name: "Via handoff 2", email })),
      ]);
      for (const x of losses(out)) expect(isIdentityConflict(x) || isHandoffRefusal(x), JSON.stringify(x)).toBe(true); // never a deadlock (40P01) or a serialisation error
      expect(await count(`org_id = '${ORG_A}' and lower(btrim(email)) = '${email}'`), JSON.stringify(out)).toBe(1);
      const b2c = wins(out.slice(0, 2));
      if (b2c.length === 2) expect(new Set(b2c.map((w) => w.r.customer_id)).size).toBe(1);
    }
    await expectNoDuplicates();
  }, 240000);

  it("different people at the same time all succeed (no false conflicts, no false merging)", async () => {
    const racers = await crew(STAFF_A);
    const out = await Promise.all(racers.map((c, i) => run(c, insert(ORG_A, { email: `distinct${i}-${uniq()}@example.com`, phone: `+91 9${String(100000000 + i * 7919 + seq).slice(0, 9)}`, instagram: `distinct.${i}.${uniq()}` }))));
    expect(losses(out), JSON.stringify(losses(out))).toHaveLength(0);
    expect(new Set(wins(out).map((w) => w.r)).size).toBe(RACERS);
  });

  it("a number with a country code and the same number without one are only a possible match: both are created, neither blocks the other", async () => {
    const tail = `9${String(800000000 + (++seq % 100000000))}`.slice(0, 10);
    const racers = await crew(STAFF_A, 4);
    const out = await Promise.all([run(racers[0], insert(ORG_A, { phone: `+91 ${tail}` })), run(racers[1], insert(ORG_A, { phone: tail })), run(racers[2], insert(ORG_A, { phone: `+44 ${tail}` })), run(racers[3], insert(ORG_A, { phone: `0${tail}` }))]);
    // +91 and +44 are different people; the two national spellings are one person; so three customers are expected, and the national pair conflicts with each other
    expect(wins(out).length).toBe(3);
    for (const x of losses(out)) expect(isIdentityConflict(x)).toBe(true);
    const report = (await rows(`select public.customer_duplicate_groups('${ORG_A}') r`))[0].r;
    expect(report.possible.length).toBeGreaterThan(0); // reported for a person, never merged
  });

  it("simultaneous edits that would give two customers the same email: exactly one wins", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const [a, b] = [(await admin.query(insert(ORG_A, { email: `ea${round}-${uniq()}@example.com` }))).rows[0].r, (await admin.query(insert(ORG_A, { email: `eb${round}-${uniq()}@example.com` }))).rows[0].r];
      const shared = `edit-shared${round}-${uniq()}@example.com`;
      const racers = await crew(STAFF_A, 4);
      const out = await Promise.all([a, b, a, b].map((target, i) => run(racers[i], `update public.customers set email = ${q(i < 2 ? shared : shared.toUpperCase())} where id = '${target}' returning 1 as r`)));
      expect(await count(`org_id = '${ORG_A}' and lower(email) = '${shared}'`), JSON.stringify(out)).toBe(1);
      for (const x of losses(out)) expect(isIdentityConflict(x)).toBe(true);
    }
  }, 180000);

  it("overlapping multi-detail requests in every order never deadlock, and leave no duplicate behind", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const e = [`ov${round}a-${uniq()}@example.com`, `ov${round}b-${uniq()}@example.com`];
      const p = [`+91 9${String(500000000 + seq * 13 + round).slice(0, 9)}`, `+91 9${String(600000000 + seq * 17 + round).slice(0, 9)}`];
      const g = [`ov.${round}.a.${uniq()}`, `ov.${round}.b.${uniq()}`];
      const racers = await crew(STAFF_A, 8);
      const reqs = [
        insert(ORG_A, { email: e[0], phone: p[0] }), insert(ORG_A, { email: e[1], phone: p[0] }), insert(ORG_A, { email: e[0], phone: p[1] }), insert(ORG_A, { email: e[1], phone: p[1], instagram: g[0] }),
        insert(ORG_A, { instagram: g[0], phone: p[0] }), insert(ORG_A, { instagram: g[1], email: e[0] }), enquiry({ name: "O1", email: e[1], instagram: g[1] }), enquiry({ name: "O2", phone: p[1], instagram: g[0] }),
      ];
      const out = await Promise.all(racers.map((c, i) => run(c, reqs[i])));
      for (const x of losses(out)) expect(x.code, JSON.stringify(x)).not.toBe("40P01"); // deadlock detected
      for (const x of losses(out)) expect(x.code, JSON.stringify(x)).not.toBe("40001");
      for (const x of losses(out)) expect(isIdentityConflict(x), JSON.stringify(x)).toBe(true);
    }
    await expectNoDuplicates();
  }, 240000);

  it("the same details in two organisations at the same time make one customer in each", async () => {
    const email = `xorg-${uniq()}@example.com`;
    const [a, b] = [await crew(STAFF_A, 3), await crew(OWNER_B, 3)];
    const out = await Promise.all([...a.map((c) => run(c, insert(ORG_A, { email }))), ...b.map((c) => run(c, insert(ORG_B, { email })))]);
    expect(wins(out)).toHaveLength(2);
    expect(await count(`org_id = '${ORG_A}' and email = '${email}'`)).toBe(1);
    expect(await count(`org_id = '${ORG_B}' and email = '${email}'`)).toBe(1);
  });
});
