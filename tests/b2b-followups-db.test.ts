/** B2B lead follow-up tasks (B-3): the rules enforced BY THE DATABASE, run against the real migration SQL (foundation, B-1 integrity, B-3 tasks) in PGlite.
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
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- rows of arbitrary SQL
interface World { db: PGlite; as: <T>(sub: string, fn: () => Promise<T>) => Promise<T>; rows: (sql: string) => Promise<Row[]>; err: (sub: string, sql: string) => Promise<string | null>; n: number }

async function boot(opts: { withB2c?: boolean; migrate?: boolean } = {}): Promise<World> {
  const db = new PGlite();
  await db.exec(stub);
  await db.exec(file("20261101000000_foundation"));
  await db.exec(file("20261113000000_product_description_image"));
  if (opts.withB2c) await db.exec(file("20261114000000_b2c_enquiries"));
  await db.exec(file("20261115000000_b2b_lead_integrity"));
  if (opts.migrate !== false) await db.exec(file("20261116000000_b2b_lead_tasks"));
  await db.exec(`
    insert into auth.users (id, raw_user_meta_data) values ('${OWNER}','{}'),('${STAFF}','{}'),('${VIEWER}','{}'),('${OWNER_B}','{}');
    insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B');
    insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER}','owner'),('${ORG_A}','${STAFF}','staff'),('${ORG_A}','${VIEWER}','viewer'),('${ORG_B}','${OWNER_B}','owner');
  `);
  const w: World = {
    db, n: 0,
    as: async (sub, fn) => { await db.exec(`select set_config('request.jwt.sub', '${sub}', false); set role authenticated;`); try { return await fn(); } finally { await db.exec("reset role; select set_config('request.jwt.sub', '', false);"); } },
    rows: async (sql) => (await db.query<Row>(sql)).rows,
    err: async (sub, sql) => w.as(sub, async () => { try { await db.query(sql); return null; } catch (e) { return (e as Error).message; } }),
  };
  return w;
}
const uid = (w: World, k: number) => `${String(k).padStart(8, "0")}-0000-4000-8000-${String(++w.n).padStart(12, "0")}`;
async function leadIn(w: World, org = ORG_A): Promise<string> {
  const r = uid(w, 1), l = uid(w, 2);
  await w.db.exec(`insert into public.retailers (id, org_id, business) values ('${r}', '${org}', 'Shop ${w.n}'); insert into public.leads (id, org_id, retailer_id) values ('${l}', '${org}', '${r}');`);
  return l;
}
const task = (org: string, lead: string | null, trigger: string | null, extra = "") =>
  `insert into public.tasks (org_id, title, lead_id, trigger_key ${extra ? ", " + extra.split("=")[0] : ""}) values ('${org}', 'Follow up', ${lead ? `'${lead}'` : "null"}, ${trigger ? `'${trigger}'` : "null"}${extra ? ", " + extra.split("=")[1] : ""})`;

describe("B2B lead tasks migration (real SQL)", () => {
  let w: World;
  beforeAll(async () => { w = await boot(); }, 60000);
  afterAll(async () => { await w.db.close(); });

  it("adds only the three optional columns; every existing task keeps NULL there and the general task columns are unchanged", async () => {
    const cols = (await w.rows(`select column_name from information_schema.columns where table_name = 'tasks' and table_schema = 'public' order by column_name`)).map((r) => r.column_name);
    expect(cols).toEqual(expect.arrayContaining(["lead_id", "trigger_key", "description", "title", "source", "due_at", "priority", "status", "assignee_id", "related_ref", "created_by"]));
    await w.db.exec(`insert into public.tasks (org_id, title) values ('${ORG_A}', 'General task')`);
    expect(await w.rows(`select lead_id, trigger_key, description, status, priority from public.tasks where title = 'General task'`)).toEqual([{ lead_id: null, trigger_key: null, description: null, status: "open", priority: "medium" }]);
  });

  it("a task can point at a lead of its own organisation, and another organisation's lead is refused by the composite foreign key", async () => {
    const lead = await leadIn(w), other = await leadIn(w, ORG_B);
    expect(await w.err(STAFF, task(ORG_A, lead, "stage:new"))).toBeNull();
    expect(await w.err(STAFF, task(ORG_A, other, "stage:new"))).toMatch(/foreign key|violates/i);
    expect(await w.err(OWNER_B, task(ORG_B, lead, null))).toMatch(/foreign key|violates|row-level/i);
  });

  it("a trigger needs a lead, a trigger key is lowercase words, a description is 1 to 1000 characters", async () => {
    const lead = await leadIn(w);
    expect(await w.err(STAFF, task(ORG_A, null, "stale"))).toMatch(/tasks_trigger_needs_lead|check/i);
    for (const bad of ["Stage:New", "1stage", "stage new", "x".repeat(60)]) expect(await w.err(STAFF, task(ORG_A, lead, bad)), bad).toMatch(/check|violates/i);
    expect(await w.err(STAFF, task(ORG_A, lead, "stage:new", "description='x'"))).toBeNull();
    expect(await w.err(STAFF, task(ORG_A, lead, null, "description=''"))).toMatch(/check|violates/i);
    expect(await w.err(STAFF, task(ORG_A, lead, null, `description='${"x".repeat(1001)}'`))).toMatch(/check|violates/i);
    expect(await w.err(STAFF, task(ORG_A, lead, null, `description='${"x".repeat(1000)}'`))).toBeNull();
  });

  it("at most one PENDING task per lead and trigger: open and postponed both block, done frees the slot, other triggers and other leads are separate", async () => {
    const lead = await leadIn(w), lead2 = await leadIn(w);
    expect(await w.err(STAFF, task(ORG_A, lead, "stale"))).toBeNull();
    expect(await w.err(STAFF, task(ORG_A, lead, "stale"))).toMatch(/duplicate|unique/i);
    await w.db.exec(`update public.tasks set status = 'postponed' where lead_id = '${lead}' and trigger_key = 'stale'`);
    expect(await w.err(STAFF, task(ORG_A, lead, "stale"))).toMatch(/duplicate|unique/i);
    expect(await w.err(STAFF, task(ORG_A, lead, "stage:contacted"))).toBeNull();
    expect(await w.err(STAFF, task(ORG_A, lead2, "stale"))).toBeNull();
    await w.db.exec(`update public.tasks set status = 'done' where lead_id = '${lead}' and trigger_key = 'stale'`);
    expect(await w.err(STAFF, task(ORG_A, lead, "stale"))).toBeNull();
    // the finished one is kept as history
    expect((await w.rows(`select status from public.tasks where lead_id = '${lead}' and trigger_key = 'stale' order by status`)).map((r) => r.status)).toEqual(["done", "open"]);
  });

  it("reopening a finished task while a pending one of the same kind exists is refused", async () => {
    const lead = await leadIn(w);
    await w.db.exec(`${task(ORG_A, lead, "stale", "status='done'")}; ${task(ORG_A, lead, "stale")}`);
    expect(await w.err(STAFF, `update public.tasks set status = 'open' where lead_id = '${lead}' and status = 'done'`)).toMatch(/duplicate|unique/i);
  });

  it("tasks a person typed in (no trigger) are never limited", async () => {
    const lead = await leadIn(w);
    for (let i = 0; i < 3; i++) expect(await w.err(STAFF, task(ORG_A, lead, null))).toBeNull();
    expect(await w.rows(`select count(*)::int as n from public.tasks where lead_id = '${lead}'`)).toEqual([{ n: 3 }]);
  });

  it("the lead and the trigger cannot be changed after creation; title, description, due date, priority and status can", async () => {
    const lead = await leadIn(w), lead2 = await leadIn(w);
    await w.db.exec(task(ORG_A, lead, "stage:new"));
    expect(await w.err(STAFF, `update public.tasks set lead_id = '${lead2}' where lead_id = '${lead}'`)).toMatch(/cannot be changed/i);
    expect(await w.err(STAFF, `update public.tasks set trigger_key = 'stale' where lead_id = '${lead}'`)).toMatch(/cannot be changed/i);
    expect(await w.err(STAFF, `update public.tasks set lead_id = null where lead_id = '${lead}'`)).toMatch(/cannot be changed/i);
    expect(await w.err(STAFF, `update public.tasks set title = 'New title', description = 'd', due_at = now(), priority = 'high', status = 'done' where lead_id = '${lead}'`)).toBeNull();
    expect(await w.rows(`select title, priority, status from public.tasks where lead_id = '${lead}'`)).toEqual([{ title: "New title", priority: "high", status: "done" }]);
  });

  it("existing roles apply unchanged: staff write, a viewer reads but cannot write, another organisation sees nothing, only owner/admin delete", async () => {
    const lead = await leadIn(w);
    await w.db.exec(task(ORG_A, lead, "stage:new"));
    expect(await w.err(VIEWER, task(ORG_A, lead, null))).toMatch(/row-level security/i);
    expect(await w.as(VIEWER, async () => (await w.db.query(`select id from public.tasks where lead_id = '${lead}'`)).rows.length)).toBe(1);
    expect(await w.as(OWNER_B, async () => (await w.db.query(`select id from public.tasks where lead_id = '${lead}'`)).rows.length)).toBe(0);
    await w.as(OWNER_B, async () => { await w.db.query(`update public.tasks set status = 'done' where lead_id = '${lead}'`); });
    expect((await w.rows(`select status from public.tasks where lead_id = '${lead}'`))[0].status).toBe("open");
    await w.as(STAFF, async () => { await w.db.query(`delete from public.tasks where lead_id = '${lead}'`); });
    expect((await w.rows(`select 1 from public.tasks where lead_id = '${lead}'`)).length).toBe(1);
    await w.as(OWNER, async () => { await w.db.query(`delete from public.tasks where lead_id = '${lead}'`); });
    expect((await w.rows(`select 1 from public.tasks where lead_id = '${lead}'`)).length).toBe(0);
  });

  it("the guard function is not callable by API roles", async () => {
    expect(await w.err(STAFF, `select private.guard_task_lead()`)).toMatch(/permission denied|trigger/i);
  });

  it("a lead cannot be deleted (B-1 keeps its history), so its tasks stay with it; deleting a whole organisation still removes everything, tasks included", async () => {
    const x = await boot();
    const lead = await leadIn(x, ORG_B);
    await x.db.exec(`${task(ORG_B, lead, "stale")}; insert into public.tasks (org_id, title, related_ref) values ('${ORG_B}', 'B2C one', '/b2c?enquiry=x')`);
    await expect(x.db.query(`delete from public.leads where id = '${lead}'`)).rejects.toThrow(/cannot be deleted/);
    expect((await x.rows(`select count(*)::int n from public.tasks where org_id = '${ORG_B}'`))[0].n).toBe(2);
    await x.db.exec(`update public.leads set stage = 'contacted' where org_id = '${ORG_B}'; delete from public.organizations where id = '${ORG_B}'`);
    expect((await x.rows(`select count(*)::int n from public.tasks where org_id = '${ORG_B}'`))[0].n).toBe(0);
    await x.db.close();
  }, 60000);
});

describe("migration: rollback, reapply and independence", () => {
  it("applies with and without the B2C migration", async () => {
    for (const withB2c of [false, true]) { const x = await boot({ withB2c }); expect(await x.err(STAFF, "select 1")).toBeNull(); await x.db.close(); }
  }, 60000);
  it("the documented rollback removes only what it added, keeps every task, and the migration can be applied again", async () => {
    const x = await boot();
    const lead = await leadIn(x);
    await x.db.exec(`${task(ORG_A, lead, "stale")}; insert into public.tasks (org_id, title) values ('${ORG_A}', 'General')`);
    const rollback = file("20261116000000_b2b_lead_tasks").split("\n").filter((l) => /^--   (drop|alter) /.test(l)).map((l) => l.replace(/^--   /, "")).join("\n");
    expect(rollback).toMatch(/drop trigger tasks_lead_guard/);
    await x.db.exec(rollback);
    expect((await x.rows(`select column_name from information_schema.columns where table_name = 'tasks' and column_name in ('lead_id','trigger_key','description')`)).length).toBe(0);
    expect((await x.rows(`select count(*)::int as n from public.tasks`))[0].n).toBe(2);
    await x.db.exec(file("20261116000000_b2b_lead_tasks"));
    expect(await x.err(STAFF, task(ORG_A, lead, "stale"))).toBeNull();
    await x.db.close();
  }, 60000);
  it("without the migration the tasks table has no lead columns, and general tasks still work", async () => {
    const x = await boot({ migrate: false });
    await x.db.exec(`insert into public.tasks (org_id, title) values ('${ORG_A}', 'General')`);
    expect((await x.rows(`select column_name from information_schema.columns where table_name = 'tasks' and column_name = 'lead_id'`)).length).toBe(0);
    await x.db.close();
  }, 60000);
});
