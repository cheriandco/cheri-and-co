/** B2B sales activity history (B-4): the rules enforced BY THE DATABASE, run against the real migration SQL (foundation, B-1 integrity, optional B2C and B-3, B-4)
 *  in PGlite. Supabase's own pieces are stubbed; nothing here talks to a hosted project. */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACTIVITY_TYPES } from "@/lib/b2b-activities";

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

async function boot(opts: { withB2c?: boolean; withTasks?: boolean; migrate?: boolean } = {}): Promise<World> {
  const db = new PGlite();
  await db.exec(stub);
  await db.exec(file("20261101000000_foundation"));
  await db.exec(file("20261113000000_product_description_image"));
  if (opts.withB2c) await db.exec(file("20261114000000_b2c_enquiries"));
  await db.exec(file("20261115000000_b2b_lead_integrity"));
  if (opts.withTasks) await db.exec(file("20261116000000_b2b_lead_tasks"));
  if (opts.migrate !== false) await db.exec(file("20261117000000_b2b_lead_activities"));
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
async function leadIn(w: World, org = ORG_A): Promise<{ r: string; l: string }> {
  const r = uid(w, 1), l = uid(w, 2);
  await w.db.exec(`insert into public.retailers (id, org_id, business) values ('${r}', '${org}', 'Shop ${w.n}'); insert into public.leads (id, org_id, retailer_id) values ('${l}', '${org}', '${r}');`);
  return { r, l };
}
const act = (org: string, lead: string, type: string, extra = "") =>
  `insert into public.lead_activities (org_id, lead_id, retailer_id, type, description ${extra ? ", " + extra.split("=")[0] : ""}) values ('${org}', '${lead}', null, '${type}', 'Spoke to the buyer' ${extra ? ", " + extra.split("=")[1] : ""})`;
const lastActivity = async (w: World, lead: string) => new Date((await w.rows(`select last_activity_at from public.leads where id = '${lead}'`))[0].last_activity_at).getTime();

describe.each([{ withTasks: false }, { withTasks: true }])("B2B lead activities migration (real SQL; B-3 migration applied: $withTasks)", ({ withTasks }) => {
  let w: World;
  beforeAll(async () => { w = await boot({ withTasks }); }, 60000);
  afterAll(async () => { await w.db.close(); });

  it("records every activity type, setting the retailer from the lead, the creator from the session and the recording time itself", async () => {
    const { r, l } = await leadIn(w);
    for (const t of ACTIVITY_TYPES) expect(await w.err(STAFF, act(ORG_A, l, t)), t).toBeNull();
    const rows = await w.rows(`select type, retailer_id, created_by, org_id from public.lead_activities where lead_id = '${l}' order by type`);
    expect(rows.map((x) => x.type).sort()).toEqual([...ACTIVITY_TYPES].sort());
    for (const x of rows) expect(x).toMatchObject({ retailer_id: r, created_by: STAFF, org_id: ORG_A });
  });
  it("rejects an unknown type, an empty or over-long description", async () => {
    const { l } = await leadIn(w);
    expect(await w.err(STAFF, act(ORG_A, l, "sms"))).toMatch(/check|violates/i);
    expect(await w.err(STAFF, `insert into public.lead_activities (org_id, lead_id, type, description) values ('${ORG_A}', '${l}', 'note', '   ')`)).toMatch(/check|violates/i);
    expect(await w.err(STAFF, `insert into public.lead_activities (org_id, lead_id, type, description) values ('${ORG_A}', '${l}', 'note', '${"x".repeat(2001)}')`)).toMatch(/check|violates/i);
    expect(await w.err(STAFF, `insert into public.lead_activities (org_id, lead_id, type, description) values ('${ORG_A}', '${l}', 'note', '${"x".repeat(2000)}')`)).toBeNull();
  });
  it("tenant isolation: another organisation's lead or retailer cannot be attached, and a retailer that is not the lead's is refused", async () => {
    const a = await leadIn(w), b = await leadIn(w, ORG_B), a2 = await leadIn(w);
    expect(await w.err(STAFF, act(ORG_A, b.l, "note"))).toMatch(/does not exist|foreign key|violates/i);
    expect(await w.err(OWNER_B, act(ORG_B, a.l, "note"))).toMatch(/does not exist|foreign key|violates|row-level/i);
    expect(await w.err(STAFF, `insert into public.lead_activities (org_id, lead_id, retailer_id, type, description) values ('${ORG_A}', '${a.l}', '${a2.r}', 'note', 'x')`)).toMatch(/does not belong/i);
    expect(await w.err(STAFF, `insert into public.lead_activities (org_id, lead_id, retailer_id, type, description) values ('${ORG_B}', '${a.l}', '${a.r}', 'note', 'x')`)).toMatch(/does not exist|row-level|violates/i);
    expect((await w.rows(`select count(*)::int n from public.lead_activities where lead_id in ('${a.l}', '${b.l}')`))[0].n).toBe(0);
  });
  it("the creator cannot be forged: a different created_by is refused", async () => {
    const { l } = await leadIn(w);
    expect(await w.err(STAFF, act(ORG_A, l, "note", `created_by='${OWNER}'`))).toMatch(/signed-in member/i);
    expect(await w.err(STAFF, act(ORG_A, l, "note", `created_by='${STAFF}'`))).toBeNull();
  });
  it("permissions: a viewer reads but cannot record; another organisation reads nothing; staff and owner record", async () => {
    const { l } = await leadIn(w);
    expect(await w.err(VIEWER, act(ORG_A, l, "note"))).toMatch(/row-level security/i);
    expect(await w.err(OWNER, act(ORG_A, l, "call"))).toBeNull();
    expect(await w.as(VIEWER, async () => (await w.db.query(`select id from public.lead_activities where lead_id = '${l}'`)).rows.length)).toBe(1);
    expect(await w.as(OWNER_B, async () => (await w.db.query(`select id from public.lead_activities where lead_id = '${l}'`)).rows.length)).toBe(0);
  });
  it("append-only: no update or delete for any role, not even the table owner; the only permitted change clears a deleted user from created_by", async () => {
    const { l } = await leadIn(w);
    await w.db.exec(act(ORG_A, l, "note", `created_by='${STAFF}'`));
    for (const u of [STAFF, OWNER]) {
      expect(await w.err(u, `update public.lead_activities set description = 'edited' where lead_id = '${l}'`)).toMatch(/permission denied/i);
      expect(await w.err(u, `delete from public.lead_activities where lead_id = '${l}'`)).toMatch(/permission denied/i);
    }
    await expect(w.db.query(`update public.lead_activities set description = 'edited' where lead_id = '${l}'`)).rejects.toThrow(/cannot be changed or deleted/);
    await expect(w.db.query(`update public.lead_activities set occurred_at = now() - interval '1 day' where lead_id = '${l}'`)).rejects.toThrow(/cannot be changed or deleted/);
    await expect(w.db.query(`delete from public.lead_activities where lead_id = '${l}'`)).rejects.toThrow(/cannot be changed or deleted/);
    await w.db.exec(`delete from auth.users where id = '${STAFF}'; insert into auth.users (id, raw_user_meta_data) values ('${STAFF}','{}');`); // account removed: the FK clears created_by
    expect(await w.rows(`select description, created_by from public.lead_activities where lead_id = '${l}'`)).toEqual([{ description: "Spoke to the buyer", created_by: null }]);
    await w.db.exec(`insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${STAFF}','staff') on conflict do nothing`);
  });
  it("dates: now by default; the past is allowed (up to 2 years), the future is not; the recording time is never client-set", async () => {
    const { l } = await leadIn(w);
    expect(await w.err(STAFF, act(ORG_A, l, "call", `occurred_at=now() - interval '3 days'`))).toBeNull();
    expect(await w.err(STAFF, act(ORG_A, l, "call", `occurred_at=now() + interval '1 hour'`))).toMatch(/future/i);
    expect(await w.err(STAFF, act(ORG_A, l, "call", `occurred_at=now() - interval '3 years'`))).toMatch(/2 years/i);
    expect(await w.err(STAFF, act(ORG_A, l, "call", `created_at=now() - interval '30 days'`))).toBeNull();
    const rows = await w.rows(`select created_at, occurred_at from public.lead_activities where lead_id = '${l}'`);
    for (const x of rows) expect(Date.now() - new Date(x.created_at).getTime()).toBeLessThan(60_000);
  });
  it("last_activity_at: raised to when it happened, never lowered by a back-dated entry, and only that column of the lead changes", async () => {
    const { l } = await leadIn(w);
    await w.db.exec(`update public.leads set last_activity_at = now() - interval '20 days' where id = '${l}'`);
    const before = (await w.rows(`select stage, score, temperature, owner_id, source from public.leads where id = '${l}'`))[0];
    const was = await lastActivity(w, l);
    await w.err(STAFF, act(ORG_A, l, "call", `occurred_at=now() - interval '30 days'`)); // older than the lead's own date: no change
    expect(await lastActivity(w, l)).toBe(was);
    await w.err(STAFF, act(ORG_A, l, "meeting", `occurred_at=now() - interval '5 days'`));
    const five = await lastActivity(w, l);
    expect(five).toBeGreaterThan(was); expect(Date.now() - five).toBeGreaterThan(4 * 86_400_000); expect(Date.now() - five).toBeLessThan(6 * 86_400_000);
    await w.err(STAFF, act(ORG_A, l, "note"));
    expect(Date.now() - (await lastActivity(w, l))).toBeLessThan(60_000);
    await w.err(STAFF, act(ORG_A, l, "email", `occurred_at=now() - interval '2 days'`)); // earlier than the lead's date now: not lowered
    expect(Date.now() - (await lastActivity(w, l))).toBeLessThan(60_000);
    expect((await w.rows(`select stage, score, temperature, owner_id, source from public.leads where id = '${l}'`))[0]).toEqual(before);
  });
  it("stage history is untouched by activity: recording adds no history row, and a stage change adds no activity", async () => {
    const { l } = await leadIn(w);
    const hist = async () => (await w.rows(`select count(*)::int n from public.lead_stage_history where lead_id = '${l}'`))[0].n;
    expect(await hist()).toBe(1);
    for (const t of ACTIVITY_TYPES) await w.err(STAFF, act(ORG_A, l, t));
    expect(await hist()).toBe(1);
    await w.as(STAFF, async () => { await w.db.query(`update public.leads set stage = 'contacted' where id = '${l}'`); });
    expect(await hist()).toBe(2);
    expect((await w.rows(`select count(*)::int n from public.lead_activities where lead_id = '${l}'`))[0].n).toBe(ACTIVITY_TYPES.length);
    expect((await w.rows(`select to_stage from public.lead_stage_history where lead_id = '${l}' order by created_at, to_stage`)).map((x) => x.to_stage).sort()).toEqual(["contacted", "new"]);
  });
  it("the guard functions are not callable by API roles", async () => {
    expect(await w.err(STAFF, `select private.touch_lead_activity()`)).toMatch(/permission denied|trigger/i);
  });
  it("a lead cannot be deleted (B-1), so its history stays; deleting a whole organisation removes the activities too", async () => {
    const x = await boot({ withTasks });
    const { l } = await leadIn(x, ORG_B);
    await x.db.exec(act(ORG_B, l, "note"));
    await expect(x.db.query(`delete from public.leads where id = '${l}'`)).rejects.toThrow(/cannot be deleted/);
    expect((await x.rows(`select count(*)::int n from public.lead_activities where org_id = '${ORG_B}'`))[0].n).toBe(1);
    await x.db.exec(`update public.leads set stage = 'contacted' where org_id = '${ORG_B}'; delete from public.organizations where id = '${ORG_B}'`);
    expect((await x.rows(`select count(*)::int n from public.lead_activities where org_id = '${ORG_B}'`))[0].n).toBe(0);
    await x.db.close();
  }, 60000);
});

describe("migration: rollback, reapply and independence", () => {
  it("applies with and without the B2C and B-3 migrations", async () => {
    for (const o of [{ withB2c: false }, { withB2c: true, withTasks: true }]) { const x = await boot(o); expect((await x.rows("select count(*)::int n from public.lead_activities"))[0].n).toBe(0); await x.db.close(); }
  }, 60000);
  it("the documented rollback removes only what it added, leaves leads and last_activity_at alone, and the migration can be applied again", async () => {
    const x = await boot();
    const { l } = await leadIn(x);
    await x.err(STAFF, act(ORG_A, l, "note", `occurred_at=now() - interval '2 days'`));
    const at = await lastActivity(x, l);
    const rollback = file("20261117000000_b2b_lead_activities").split("\n").filter((s) => /^--   drop /.test(s)).map((s) => s.replace(/^--   /, "")).join("\n");
    expect(rollback).toMatch(/drop table public.lead_activities/);
    await x.db.exec(rollback);
    expect((await x.rows(`select 1 from information_schema.tables where table_name = 'lead_activities'`)).length).toBe(0);
    expect(await lastActivity(x, l)).toBe(at);
    expect((await x.rows(`select count(*)::int n from public.leads`))[0].n).toBe(1);
    await x.db.exec(file("20261117000000_b2b_lead_activities"));
    expect(await x.err(STAFF, act(ORG_A, l, "note"))).toBeNull();
    await x.db.close();
  }, 60000);
  it("without the migration nothing else changes: leads and stage history work as before", async () => {
    const x = await boot({ migrate: false });
    const { l } = await leadIn(x);
    await x.as(STAFF, async () => { await x.db.query(`update public.leads set stage = 'contacted' where id = '${l}'`); });
    expect((await x.rows(`select count(*)::int n from public.lead_stage_history where lead_id = '${l}'`))[0].n).toBe(2);
    await x.db.close();
  }, 60000);
});
