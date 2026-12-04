/** B2C Sales Agent: concurrency against a REAL PostgreSQL server with independent connections (the migrations as real SQL, nothing mocked).
 *
 *  PGlite is single-connection and cannot race anything, so this starts a disposable PostgreSQL (the embedded-postgres package, listening on 127.0.0.1 only, in a
 *  temporary directory that is deleted afterwards) and opens many separate client sessions, each its own backend process and transaction. It never connects to
 *  Supabase or any hosted database.
 *
 *  It needs two packages that are deliberately NOT dependencies of this project: `embedded-postgres` and `pg`. Install them outside the project and point
 *  CHERI_PG_MODULES at that folder:
 *      mkdir <dir> && cd <dir> && npm init -y && npm i embedded-postgres pg
 *      CHERI_PG_MODULES=<dir> npx vitest run tests/b2c-enquiry-concurrency.test.ts
 *  Without CHERI_PG_MODULES the whole file is skipped (and says so in the test report). */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const MODULES = process.env.CHERI_PG_MODULES;
const RACERS = 6;

const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "bbbbbbbb-0000-0000-0000-000000000002";
const OWNER_A = "11111111-0000-0000-0000-000000000001";
const STAFF_A = "11111111-0000-0000-0000-000000000002";
const STAFF_A2 = "11111111-0000-0000-0000-000000000005";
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
interface Client { query(sql: string): Promise<{ rows: Json[] }>; end(): Promise<void> }
type Outcome = { ok: true; r: Json } | { ok: false; message: string; code?: string };

describe.skipIf(!MODULES)("B2C enquiries against a real PostgreSQL (independent connections)", () => {
  let server: { stop(): Promise<void> } | null = null;
  let dir = "";
  let connect: () => Promise<Client>;
  let admin: Client;
  const open: Client[] = [];
  let n = 0;
  let seq = 0;
  const id = () => `00000001-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  const q = (v: string | null) => (v === null ? "null" : `'${v.replace(/'/g, "''")}'`);

  async function actor(sub: string): Promise<Client> {
    const c = await connect(); open.push(c);
    await c.query(`select set_config('request.jwt.sub', '${sub}', false)`);
    await c.query("set role authenticated");
    return c;
  }
  const crew = (sub: string, size = RACERS) => Promise.all(Array.from({ length: size }, () => actor(sub)));
  const rows = async (sql: string) => (await admin.query(sql)).rows;
  const count = async (table: string, where = "true") => Number((await rows(`select count(*)::int n from public.${table} where ${where}`))[0].n);
  async function run(c: Client, sql: string): Promise<Outcome> {
    try { return { ok: true, r: (await c.query(sql)).rows[0]?.r }; } catch (e) { const x = e as Error & { code?: string }; return { ok: false, message: x.message, code: x.code }; }
  }
  const wins = (o: Outcome[]) => o.filter((x) => x.ok) as Extract<Outcome, { ok: true }>[];
  const losses = (o: Outcome[]) => o.filter((x) => !x.ok) as Extract<Outcome, { ok: false }>[];
  const enquirySql = (o: { org?: string; source?: string; customerId?: string | null; msg: string; customer?: Record<string, string | null> | null }) =>
    `select public.create_b2c_enquiry('${o.org ?? ORG_A}', '${o.source ?? "instagram"}', ${q(o.customerId ?? null)}, null, 'subject', ${q(o.msg)}, ${o.customer ? `${q(JSON.stringify(o.customer))}::jsonb` : "null"}) as r`;
  const unique = (label: string) => `${label} ${++seq} ${Math.random().toString(36).slice(2, 8)}`;

  /** An enquiry with one inbound message and one outbound draft, made as the superuser so no rule is under test while it is set up. */
  async function draft(): Promise<{ e: string; m: string; body: string }> {
    const e = id(), m = id(), body = "Thank you for your message. We would be happy to help.\n\nCheri & Co.";
    await admin.query(`insert into public.enquiries (id, org_id, subject) values ('${e}', '${ORG_A}', 'subject');
      insert into public.enquiry_messages (org_id, enquiry_id, direction, body) values ('${ORG_A}', '${e}', 'inbound', 'Do you have hoops?');
      insert into public.enquiry_messages (id, org_id, enquiry_id, direction, body, status, generated_by) values ('${m}', '${ORG_A}', '${e}', 'outbound', ${q(body)}, 'draft', 'template')`);
    return { e, m, body };
  }
  const followUp = (e: string, org = ORG_A) => `insert into public.tasks (org_id, title, source, related_ref) values ('${org}', 'Follow up: call', 'B2C enquiry', '/b2c?enquiry=${e}') returning id as r`;

  beforeAll(async () => {
    const req = createRequire(join(MODULES as string, "package.json"));
    const EmbeddedPostgres = (req("embedded-postgres") as { default?: unknown }).default ?? req("embedded-postgres");
    const { Client: PgClient } = req("pg") as { Client: new (o: Record<string, unknown>) => Client & { connect(): Promise<void> } };
    type Srv = { initialise(): Promise<void>; start(): Promise<void>; stop(): Promise<void>; createDatabase(n: string): Promise<void> };
    let port = 0, srv: Srv | null = null;
    for (let attempt = 0; attempt < 6 && !srv; attempt++) {   // a random port can collide with another process or a reserved range: try another
      dir = mkdtempSync(join(tmpdir(), "cheri-b2c-pg-"));
      port = 54000 + Math.floor(Math.random() * 900);
      const candidate = new (EmbeddedPostgres as new (o: Record<string, unknown>) => Srv)(
        { databaseDir: dir, user: "postgres", password: "local-test-only", port, persistent: false, initdbFlags: ["--encoding=UTF8"], postgresFlags: ["-c", "max_connections=600"], onLog: () => undefined, onError: () => undefined });
      try { await candidate.initialise(); await candidate.start(); await candidate.createDatabase("b2c"); srv = candidate; }
      catch { try { await candidate.stop(); } catch { /* never started */ } rmSync(dir, { recursive: true, force: true }); }
    }
    if (!srv) throw new Error("could not start a local PostgreSQL on any of 6 random ports");
    server = srv;
    connect = async () => { const c = new PgClient({ host: "127.0.0.1", port, user: "postgres", password: "local-test-only", database: "b2c", max: 1 }); await c.connect(); return c; };
    admin = await connect(); open.push(admin);
    await admin.query(stub);
    for (const m of ["20261101000000_foundation", "20261104000000_security_hardening", "20261113000000_product_description_image", "20261114000000_b2c_enquiries", "20261115000000_b2b_lead_integrity", "20261116000000_b2b_lead_tasks", "20261117000000_b2b_lead_activities", "20261119000000_b2b_won_handoff", "20261120000000_b2c_reliability", "20261121000000_customer_identity"]) await admin.query(migration(m));
    await admin.query(`
      insert into auth.users (id, raw_user_meta_data) values ('${OWNER_A}','{}'),('${STAFF_A}','{}'),('${STAFF_A2}','{}'),('${OWNER_B}','{}');
      insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B');
      insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER_A}','owner'),('${ORG_A}','${STAFF_A}','staff'),('${ORG_A}','${STAFF_A2}','staff'),('${ORG_B}','${OWNER_B}','owner');`);
  }, 120000);

  afterEach(async () => {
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
    expect(new Set([(await a.query("select pg_backend_pid() p")).rows[0].p, (await b.query("select pg_backend_pid() p")).rows[0].p]).size).toBe(2);
    expect((await admin.query("select version() v")).rows[0].v).toMatch(/PostgreSQL/);
    expect((await admin.query("select inet_server_addr()::text a")).rows[0].a).toMatch(/127\.0\.0\.1/);
  });

  describe("customer creation", () => {
    it("simultaneous enquiries from the same NEW person (same email, different messages) create exactly one customer, and every enquiry links to it", async () => {
      for (let round = 0; round < 6; round++) {
        const email = `race${round}-${seq}@example.com`;
        const c = await crew(STAFF_A);
        const out = await Promise.all(c.map((x) => run(x, enquirySql({ msg: unique("race"), customer: { name: "Racer", email } }))));
        expect(losses(out), JSON.stringify(losses(out))).toHaveLength(0);
        expect(await count("customers", `org_id = '${ORG_A}' and email = '${email}'`)).toBe(1);
        const ids = new Set(wins(out).map((w) => w.r.customer_id));
        expect(ids.size).toBe(1);
        expect(wins(out).filter((w) => w.r.customer_created)).toHaveLength(1);
        expect(await count("enquiries", `customer_id = '${[...ids][0]}'`)).toBe(RACERS);
      }
    });

    it("the same person arriving at the same time with the same phone (same country code) in different spellings, with or without an email, still ends as one customer", async () => {
      const email = `mixed-${seq}@example.com`, tail = String(1000000000 + (++seq % 1000000)).slice(-10);
      const c = await crew(STAFF_A);
      // Every racer carries the phone (in different spellings); an email-only and a phone-only request share no identifier, so no system could know they are one person.
      // all carry the same explicit country code (a number with a code and one without are only a POSSIBLE match since the identity migration, so they are not mixed here)
      const people: Record<string, string>[] = [{ email, phone: `+91${tail}` }, { phone: `+91 ${tail}` }, { phone: `0091${tail}` }, { email, phone: `+91 ${tail}` }, { email, phone: `(+91) ${tail}` }, { phone: `+91-${tail}` }];
      const out = await Promise.all(c.map((x, i) => run(x, enquirySql({ msg: unique("mixed"), customer: { name: "Mixed", ...people[i] } }))));
      expect(losses(out), JSON.stringify(losses(out))).toHaveLength(0);
      const found = await rows(`select id from public.customers where org_id = '${ORG_A}' and (email = '${email}' or regexp_replace(coalesce(phone, ''), '\\D', '', 'g') like '%${tail}')`);
      expect(found.length).toBe(1);
      expect(new Set(wins(out).map((w) => w.r.customer_id)).size).toBe(1);
    });

    it("different people at the same time each get their own customer (no false merging)", async () => {
      const c = await crew(STAFF_A);
      const out = await Promise.all(c.map((x, i) => run(x, enquirySql({ msg: unique("distinct"), customer: { name: `Person ${i}`, email: `distinct${i}-${seq}@example.com` } }))));
      expect(losses(out)).toHaveLength(0);
      expect(new Set(wins(out).map((w) => w.r.customer_id)).size).toBe(RACERS);
    });

    it("the same email in two organisations at the same time makes one customer in each, never one shared", async () => {
      const email = `cross-${seq++}@example.com`;
      const [a, b] = [(await crew(STAFF_A, 3)), (await crew(OWNER_B, 3))];
      const out = await Promise.all([
        ...a.map((x) => run(x, enquirySql({ org: ORG_A, msg: unique("x"), customer: { name: "A", email } }))),
        ...b.map((x) => run(x, enquirySql({ org: ORG_B, msg: unique("x"), customer: { name: "B", email } }))),
      ]);
      expect(losses(out), JSON.stringify(losses(out))).toHaveLength(0);
      expect(await count("customers", `email = '${email}' and org_id = '${ORG_A}'`)).toBe(1);
      expect(await count("customers", `email = '${email}' and org_id = '${ORG_B}'`)).toBe(1);
    });

    it("a rollback under load (bad product) leaves no customer behind, even while other requests create customers", async () => {
      const email = `rollback-${seq++}@example.com`;
      const c = await crew(STAFF_A, 4);
      const bad = `select public.create_b2c_enquiry('${ORG_A}', 'instagram', null, '${id()}', 's', 'bad product', '{"name":"Rollback","email":"${email}"}'::jsonb) as r`;
      const out = await Promise.all([run(c[0], bad), run(c[1], bad), run(c[2], enquirySql({ msg: unique("ok"), customer: { name: "Fine", email: `fine-${seq}@example.com` } })), run(c[3], enquirySql({ msg: unique("ok"), customer: { name: "Fine2", email: `fine2-${seq}@example.com` } }))]);
      expect(out.filter((o) => !o.ok)).toHaveLength(2);
      expect(await count("customers", `email = '${email}'`)).toBe(0);
    });
  });

  describe("duplicate protection", () => {
    it("simultaneous identical messages (same customer, same channel) create exactly one enquiry and one inbound message; everyone gets the same id", async () => {
      for (let round = 0; round < 5; round++) {
        const known = id();
        await admin.query(`insert into public.customers (id, org_id, name, email) values ('${known}', '${ORG_A}', 'Known', 'known${n}@example.com')`);
        const msg = unique("same message");
        const c = await crew(STAFF_A);
        const out = await Promise.all(c.map((x) => run(x, enquirySql({ msg, customerId: known }))));
        expect(losses(out), JSON.stringify(losses(out))).toHaveLength(0);
        expect(wins(out).filter((w) => !w.r.duplicate)).toHaveLength(1);
        expect(new Set(wins(out).map((w) => w.r.id)).size).toBe(1);
        expect(await count("enquiry_messages", `body = ${q(msg)} and direction = 'inbound'`)).toBe(1);
      }
    });

    it("simultaneous identical messages from the same NEW person create one customer AND one enquiry", async () => {
      const email = `dupnew-${seq++}@example.com`, msg = unique("dup new person");
      const c = await crew(STAFF_A);
      const out = await Promise.all(c.map((x) => run(x, enquirySql({ msg, customer: { name: "Dup New", email } }))));
      expect(losses(out), JSON.stringify(losses(out))).toHaveLength(0);
      expect(wins(out).filter((w) => !w.r.duplicate)).toHaveLength(1);
      expect(await count("customers", `email = '${email}'`)).toBe(1);
      expect(await count("enquiries", `customer_id = (select id from public.customers where email = '${email}')`)).toBe(1);
    });

    it("the same message on different channels, from different customers, or in different organisations is NOT a duplicate", async () => {
      const msg = unique("not dup"), c = await crew(STAFF_A, 4), b = await crew(OWNER_B, 1);
      const k1 = id(), k2 = id();
      await admin.query(`insert into public.customers (id, org_id, name, email) values ('${k1}', '${ORG_A}', 'K1', 'k1-${n}@example.com'), ('${k2}', '${ORG_A}', 'K2', 'k2-${n}@example.com')`);
      const out = await Promise.all([
        run(c[0], enquirySql({ msg, source: "instagram", customerId: k1 })), run(c[1], enquirySql({ msg, source: "whatsapp", customerId: k1 })),
        run(c[2], enquirySql({ msg, source: "instagram", customerId: k2 })), run(b[0], enquirySql({ org: ORG_B, msg, source: "instagram" })),
        run(c[3], enquirySql({ msg, source: "instagram", customerId: k1 })),
      ]);
      expect(losses(out), JSON.stringify(losses(out))).toHaveLength(0);
      expect(wins(out).filter((w) => !w.r.duplicate)).toHaveLength(4);       // the fifth repeats the first
      expect(wins(out).filter((w) => w.r.duplicate)).toHaveLength(1);
    });

    it("the window is ten minutes: a repeat after it is a new enquiry, a repeat inside it is not", async () => {
      const k = id(), msg = unique("window");
      await admin.query(`insert into public.customers (id, org_id, name, email) values ('${k}', '${ORG_A}', 'Window', 'window${n}@example.com')`);
      const [a] = await crew(STAFF_A, 1);
      const first = await run(a, enquirySql({ msg, customerId: k }));
      expect(first.ok && first.r.duplicate).toBe(false);
      await admin.query(`set session_replication_role = replica; update public.enquiry_messages set created_at = now() - interval '9 minutes 30 seconds' where enquiry_id = '${(first as { r: Json }).r.id}'; set session_replication_role = origin;`);
      expect((await run(a, enquirySql({ msg, customerId: k }))).ok && ((await run(a, enquirySql({ msg, customerId: k }))) as { r: Json }).r.duplicate).toBe(true);
      await admin.query(`set session_replication_role = replica; update public.enquiry_messages set created_at = now() - interval '10 minutes 30 seconds' where enquiry_id = '${(first as { r: Json }).r.id}'; set session_replication_role = origin;`);
      const later = await run(a, enquirySql({ msg, customerId: k }));
      expect(later.ok && later.r.duplicate).toBe(false);
      expect(later.ok && later.r.id).not.toBe((first as { r: Json }).r.id);
    });
  });

  describe("follow-ups", () => {
    it("simultaneous attempts to open a follow-up on one enquiry create exactly one; the rest are refused by the unique index (23505)", async () => {
      for (let round = 0; round < 5; round++) {
        const { e } = await draft();
        const c = await crew(STAFF_A);
        const out = await Promise.all(c.map((x) => run(x, followUp(e))));
        expect(wins(out)).toHaveLength(1);
        expect(losses(out).every((l) => l.code === "23505")).toBe(true);
        expect(await count("tasks", `related_ref = '/b2c?enquiry=${e}' and status = 'open'`)).toBe(1);
      }
    });

    it("racing completions of one follow-up change it exactly once (the status-guarded update matches one row), and a repeat is harmless", async () => {
      const { e } = await draft();
      const t = (await rows(followUp(e).replace(" returning id as r", " returning id")))[0].id as string;
      const c = await crew(STAFF_A);
      const out = await Promise.all(c.map((x) => x.query(`update public.tasks set status = 'done' where id = '${t}' and org_id = '${ORG_A}' and status = 'open' returning id`).then((r) => r.rows.length)));
      expect(out.filter((k) => k === 1)).toHaveLength(1);
      expect((await rows(`select status from public.tasks where id = '${t}'`))[0].status).toBe("done");
    });

    it("racing re-opens of two done follow-ups on one enquiry leave at most one open", async () => {
      const { e } = await draft();
      const ids: string[] = [];
      for (let i = 0; i < 2; i++) ids.push((await rows(`insert into public.tasks (org_id, title, source, related_ref, status) values ('${ORG_A}', 'Follow up: d${i}', 'B2C enquiry', '/b2c?enquiry=${e}', 'done') returning id`))[0].id);
      const c = await crew(STAFF_A, 4);
      const out = await Promise.all(c.map((x, i) => run(x, `update public.tasks set status = 'open' where id = '${ids[i % 2]}' and status = 'done' returning id as r`)));
      expect(await count("tasks", `related_ref = '/b2c?enquiry=${e}' and status = 'open'`)).toBe(1);
      expect(losses(out).every((l) => l.code === "23505")).toBe(true);
    });

    it("two different staff editing the same follow-up at once never corrupt it (both writes are valid rows, the status stays a legal value)", async () => {
      const { e } = await draft();
      const t = (await rows(followUp(e).replace(" returning id as r", " returning id")))[0].id as string;
      const [a, b] = [await actor(STAFF_A), await actor(STAFF_A2)];
      await Promise.all([a.query(`update public.tasks set priority = 'high', due_at = now() + interval '1 day' where id = '${t}'`), b.query(`update public.tasks set title = 'Follow up: changed', status = 'postponed' where id = '${t}'`)]);
      const row = (await rows(`select title, status, priority, related_ref, source from public.tasks where id = '${t}'`))[0];
      expect(["open", "postponed"]).toContain(row.status);
      expect(row).toMatchObject({ related_ref: `/b2c?enquiry=${e}`, source: "B2C enquiry" });
    });
  });

  describe("approval workflow", () => {
    it("simultaneous submits of one draft create exactly one approval, and everyone is handed the same one", async () => {
      for (let round = 0; round < 4; round++) {
        const { e, m, body } = await draft();
        const c = await crew(STAFF_A);
        const out = await Promise.all(c.map((x) => run(x, `select to_jsonb(a) as r from public.submit_b2c_reply('${ORG_A}', '${e}', '${m}', ${q(body)}, 'Reply', 'subject') a`)));
        expect(losses(out), JSON.stringify(losses(out))).toHaveLength(0);
        expect(new Set(wins(out).map((w) => w.r.id)).size).toBe(1);
        expect(await count("approvals", `meta->>'messageId' = '${m}'`)).toBe(1);
        expect((await rows(`select status from public.enquiries where id = '${e}'`))[0].status).toBe("awaiting_approval");
      }
    });

    it("a submit racing an edit of the draft either approves the text it reviewed or fails; the approval text always equals the stored text", async () => {
      for (let round = 0; round < 6; round++) {
        const { e, m, body } = await draft();
        const [a, b] = await crew(STAFF_A, 2);
        const [s] = await Promise.all([
          run(a, `select to_jsonb(x) as r from public.submit_b2c_reply('${ORG_A}', '${e}', '${m}', ${q(body)}, 'Reply', 'subject') x`),
          run(b, `update public.enquiry_messages set body = 'An edited reply' where id = '${m}' returning id as r`),
        ]);
        const msg = (await rows(`select body, status, approval_id from public.enquiry_messages where id = '${m}'`))[0];
        if (msg.approval_id) expect((await rows(`select preview from public.approvals where id = '${msg.approval_id}'`))[0].preview).toBe(msg.body);
        else expect(s.ok).toBe(false);
      }
    });

    it("closing an enquiry while its reply is being submitted never ends as closed with a reply waiting for approval", async () => {
      for (let round = 0; round < 8; round++) {
        const { e, m, body } = await draft();
        const [a, b] = await crew(STAFF_A, 2);
        await Promise.all([
          run(a, `select to_jsonb(x) as r from public.submit_b2c_reply('${ORG_A}', '${e}', '${m}', ${q(body)}, 'Reply', 'subject') x`),
          run(b, `update public.enquiries set status = 'closed' where id = '${e}' returning id as r`),
        ]);
        const state = (await rows(`select e.status, exists (select 1 from public.enquiry_messages x where x.enquiry_id = e.id and x.status = 'pending_approval') as pending from public.enquiries e where e.id = '${e}'`))[0];
        expect(state.status === "closed" && state.pending, JSON.stringify(state)).toBe(false);
      }
    });
  });

  describe("permissions under concurrency", () => {
    it("a viewer and a stranger racing against staff change nothing they must not, and staff still succeed", async () => {
      await admin.query(`insert into auth.users (id, raw_user_meta_data) values ('11111111-0000-0000-0000-000000000003','{}') on conflict do nothing;
        insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','11111111-0000-0000-0000-000000000003','viewer') on conflict do nothing`);
      const staff = await crew(STAFF_A, 2), viewer = await crew("11111111-0000-0000-0000-000000000003", 2), stranger = await crew(OWNER_B, 2);
      const out = await Promise.all([...staff, ...viewer, ...stranger].map((x, i) => run(x, enquirySql({ msg: unique("perm"), customer: { name: `P${i}`, email: `perm${i}-${seq}@example.com` } }))));
      expect(wins(out)).toHaveLength(2);
      expect(losses(out)).toHaveLength(4);
      expect(await count("customers", `email like 'perm%@example.com' and name like 'P%'`)).toBe(2);
    });
  });
});
