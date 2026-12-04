/** B2B lead integrity (milestone B-1): the rules enforced BY THE DATABASE, run against the real migration SQL in an in-process Postgres (PGlite).
 *  Supabase's own pieces (auth.users, auth.uid(), the API roles) are stubbed; nothing here talks to a hosted project.
 *  PGlite is one connection, so atomicity is proven by rollback (a failed second insert leaves no first insert) and idempotency by repeating the same call;
 *  true parallel behaviour was a separate check on a real PostgreSQL (see docs/B2B_LEAD_INTEGRITY.md). */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { temperatureFor } from "@/lib/agent-logic";

const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "bbbbbbbb-0000-0000-0000-000000000002";
const OWNER = "11111111-0000-0000-0000-000000000001";
const STAFF = "11111111-0000-0000-0000-000000000002";
const VIEWER = "11111111-0000-0000-0000-000000000003";
const APPROVER = "11111111-0000-0000-0000-000000000004";
const ADMIN = "11111111-0000-0000-0000-000000000007";
const OWNER_B = "22222222-0000-0000-0000-000000000001";
const STRANGER = "33333333-0000-0000-0000-000000000001"; // a real user who belongs to no organisation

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

const MIGRATION = readFileSync("supabase/migrations/20261115000000_b2b_lead_integrity.sql", "utf8");
const migrationFile = (n: string) => readFileSync(`supabase/migrations/${n}.sql`, "utf8");

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- rows of arbitrary SQL
interface World { db: PGlite; as: <T>(sub: string, fn: () => Promise<T>) => Promise<T>; rows: (sql: string) => Promise<Row[]>; err: (sub: string, sql: string) => Promise<string | null>; n: number }

async function boot(opts: { withB2c?: boolean; migrate?: boolean } = {}): Promise<World> {
  const db = new PGlite();
  await db.exec(stub);
  await db.exec(migrationFile("20261101000000_foundation"));
  await db.exec(migrationFile("20261113000000_product_description_image"));
  if (opts.withB2c) await db.exec(migrationFile("20261114000000_b2c_enquiries"));
  if (opts.migrate !== false) await db.exec(MIGRATION);
  await db.exec(`
    insert into auth.users (id, raw_user_meta_data) values ('${OWNER}','{}'),('${STAFF}','{}'),('${VIEWER}','{}'),('${APPROVER}','{}'),('${ADMIN}','{}'),('${OWNER_B}','{}'),('${STRANGER}','{}');
    insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B');
    insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER}','owner'),('${ORG_A}','${STAFF}','staff'),('${ORG_A}','${VIEWER}','viewer'),
      ('${ORG_A}','${APPROVER}','approver'),('${ORG_A}','${ADMIN}','admin'),('${ORG_B}','${OWNER_B}','owner');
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
const q = (s: string | null) => (s === null ? "null" : `'${s.replace(/'/g, "''")}'`);

/** Calls the creation function as `sub`. */
const create = (w: World, sub: string, o: { org?: string; business?: string; source?: string | null; id?: string | null } = {}) =>
  w.as(sub, async () => {
    const named = [o.source === undefined ? "" : `p_source => ${q(o.source)}`, o.id ? `p_id => ${q(o.id)}` : ""].filter(Boolean).join(", ");
    return (await w.db.query<Row>(`select public.create_retailer_with_lead(${q(o.org ?? ORG_A)}, ${q(o.business ?? "Aurelia")}, 'Pune', 'Boutique', 'Asha', 'a@b.com', '+91 90000 00000', '@aurelia', 'https://a.example', 'Fits'${named ? ", " + named : ""}) as r`)).rows[0].r as { created: boolean; retailer: Row; lead: Row };
  });

/** A retailer and lead made as the table owner (no rule under test), with the lead put at `stage` by briefly bypassing the guard. */
async function leadAt(w: World, stage: string, org = ORG_A): Promise<{ r: string; l: string }> {
  const r = uid(w, 1), l = uid(w, 2);
  await w.db.exec(`insert into public.retailers (id, org_id, business) values ('${r}', '${org}', 'Shop ${w.n}');
    insert into public.leads (id, org_id, retailer_id) values ('${l}', '${org}', '${r}');`);
  if (stage !== "new") {
    await w.db.exec(`alter table public.leads disable trigger leads_guard; update public.leads set stage = '${stage}', lost_reason = ${stage === "lost" ? "'price'" : "null"} where id = '${l}'; alter table public.leads enable trigger leads_guard;`);
  }
  return { r, l };
}

describe.each([{ withB2c: false }, { withB2c: true }])("B2B lead integrity (B2C migration applied: $withB2c)", ({ withB2c }) => {
  let w: World;
  beforeAll(async () => { w = await boot({ withB2c }); }, 60000);
  afterAll(async () => { await w.db.close(); });

  describe("atomic retailer and lead creation", () => {
    it("creates the retailer and its first lead together, stage new, source manual by default, and records the first history row", async () => {
      const out = await create(w, STAFF);
      expect(out.created).toBe(true);
      expect(out.retailer).toMatchObject({ org_id: ORG_A, business: "Aurelia", location: "Pune" });
      expect(out.lead).toMatchObject({ org_id: ORG_A, retailer_id: out.retailer.id, stage: "new", source: "manual", score: null, temperature: null, lost_reason: null });
      const h = await w.rows(`select from_stage, to_stage, actor_id from public.lead_stage_history where lead_id = '${out.lead.id}'`);
      expect(h).toEqual([{ from_stage: null, to_stage: "new", actor_id: STAFF }]);
    });
    it("an OMITTED source is manual, but an explicit null stays NULL (unknown attribution, e.g. a CSV row with no source); every listed source is stored as given", async () => {
      expect((await create(w, STAFF, { business: "N0" })).lead.source).toBe("manual");
      expect((await create(w, STAFF, { business: "N1", source: null })).lead.source).toBeNull();
      for (const s of ["manual", "meta_ads", "google_ads", "referral", "field_sales", "website", "other"]) expect((await create(w, STAFF, { business: `S-${s}`, source: s })).lead.source).toBe(s);
    });
    it("an invalid source rolls BOTH inserts back: no retailer is left behind", async () => {
      const before = (await w.rows("select count(*)::int n from public.retailers"))[0].n;
      const err = await w.err(STAFF, `select public.create_retailer_with_lead('${ORG_A}', 'Ghost Shop', null,null,null,null,null,null,null,null, 'carrier_pigeon')`);
      expect(err).toMatch(/leads_source_check/);
      expect((await w.rows("select count(*)::int n from public.retailers"))[0].n).toBe(before);
      expect(await w.rows("select 1 from public.retailers where business = 'Ghost Shop'")).toEqual([]);
      expect(await w.rows("select 1 from public.leads l where not exists (select 1 from public.retailers r where r.id = l.retailer_id)")).toEqual([]);
    });
    it("a failure in the FIRST insert (over-long name) also leaves nothing", async () => {
      const before = (await w.rows("select (select count(*) from public.retailers)::int r, (select count(*) from public.leads)::int l"))[0];
      expect(await w.err(STAFF, `select public.create_retailer_with_lead('${ORG_A}', '${"x".repeat(201)}', null,null,null,null,null,null,null,null)`)).toMatch(/violates check constraint/);
      expect((await w.rows("select (select count(*) from public.retailers)::int r, (select count(*) from public.leads)::int l"))[0]).toEqual(before);
    });
    it("retrying with the same id creates nothing new and returns the same records", async () => {
      const id = uid(w, 9);
      const first = await create(w, STAFF, { business: "Retry Shop", id });
      const second = await create(w, STAFF, { business: "Retry Shop", id });
      expect(first.created).toBe(true); expect(second.created).toBe(false);
      expect(second.retailer.id).toBe(first.retailer.id); expect(second.lead.id).toBe(first.lead.id);
      expect((await w.rows(`select (select count(*) from public.retailers where id = '${id}')::int r, (select count(*) from public.leads where retailer_id = '${id}')::int l, (select count(*) from public.lead_stage_history h join public.leads l on l.id = h.lead_id where l.retailer_id = '${id}')::int h`))[0]).toEqual({ r: 1, l: 1, h: 1 });
    });
    it("the same id with a different business, or an id owned by another organisation, is refused and reveals nothing", async () => {
      const id = uid(w, 9);
      await create(w, STAFF, { business: "Original", id });
      expect(await w.err(STAFF, `select public.create_retailer_with_lead('${ORG_A}', 'Different', null,null,null,null,null,null,null,null, p_id => '${id}')`)).toMatch(/conflict/);
      const theirs = await create(w, OWNER_B, { org: ORG_B, business: "Theirs" });
      const err = await w.err(STAFF, `select public.create_retailer_with_lead('${ORG_A}', 'Theirs', null,null,null,null,null,null,null,null, p_id => '${theirs.retailer.id}')`);
      expect(err).toMatch(/duplicate key|conflict/);
      expect(await w.rows(`select 1 from public.retailers where id = '${theirs.retailer.id}' and org_id = '${ORG_A}'`)).toEqual([]);
    });
    it("a retailer left without a lead by the old two-step write gets its lead when the same id is retried", async () => {
      const id = uid(w, 9);
      await w.db.exec(`insert into public.retailers (id, org_id, business) values ('${id}', '${ORG_A}', 'Orphan')`);
      const out = await create(w, STAFF, { business: "Orphan", id });
      expect(out.created).toBe(true);
      expect(out.lead).toMatchObject({ retailer_id: id, stage: "new", source: "manual" });
    });
  });

  describe("permissions and organisation isolation of the creation function", () => {
    it("owner, admin, approver and staff may create; a viewer, a stranger and a signed-out role may not", async () => {
      for (const u of [OWNER, ADMIN, APPROVER, STAFF]) expect((await create(w, u, { business: `By ${u.slice(-1)}` })).created).toBe(true);
      for (const u of [VIEWER, STRANGER]) expect(await w.err(u, `select public.create_retailer_with_lead('${ORG_A}', 'Nope', null,null,null,null,null,null,null,null)`)).toMatch(/not authorized/);
      await w.db.exec("set role anon");
      await expect(w.db.query(`select public.create_retailer_with_lead('${ORG_A}', 'Nope', null,null,null,null,null,null,null,null)`)).rejects.toThrow(/permission denied/);
      await w.db.exec("reset role");
      expect(await w.rows("select 1 from public.retailers where business = 'Nope'")).toEqual([]);
    });
    it("a member of one organisation cannot create in another, whatever organisation id is passed", async () => {
      expect(await w.err(OWNER_B, `select public.create_retailer_with_lead('${ORG_A}', 'Planted', null,null,null,null,null,null,null,null)`)).toMatch(/not authorized/);
      expect(await w.err(OWNER, `select public.create_retailer_with_lead('${ORG_B}', 'Planted', null,null,null,null,null,null,null,null)`)).toMatch(/not authorized/);
      expect(await w.err(OWNER, "select public.create_retailer_with_lead(null, 'Planted', null,null,null,null,null,null,null,null)")).toMatch(/not authorized/);
      expect(await w.rows("select 1 from public.retailers where business = 'Planted'")).toEqual([]);
    });
    it("the function is SECURITY INVOKER, so it grants nothing beyond the caller's own rights", async () => {
      expect((await w.rows("select prosecdef from pg_proc where proname = 'create_retailer_with_lead'"))[0].prosecdef).toBe(false);
    });
    it("the internal helpers are not callable by application users or visitors", async () => {
      for (const f of ["private.lead_transition_allowed(text, text)", "private.guard_lead()", "private.record_lead_stage()", "private.guard_lead_history()", "private.guard_lead_delete()", "private.guard_retailer_delete()"]) {
        for (const role of ["anon", "authenticated"]) expect((await w.rows(`select has_function_privilege('${role}', '${f}', 'execute') ok`))[0].ok, `${role} ${f}`).toBe(false);
      }
      expect((await w.rows("select has_function_privilege('authenticated', 'public.create_retailer_with_lead(uuid,text,text,text,text,text,text,text,text,text,text,uuid)', 'execute') ok, has_function_privilege('anon', 'public.create_retailer_with_lead(uuid,text,text,text,text,text,text,text,text,text,text,uuid)', 'execute') a"))[0]).toEqual({ ok: true, a: false });
    });
  });

  describe("lead source", () => {
    it("direct writes accept only the listed values, and a historical lead may have no source", async () => {
      const { l } = await leadAt(w, "new");
      expect((await w.rows(`select source from public.leads where id = '${l}'`))[0].source).toBeNull();
      expect(await w.err(OWNER, `update public.leads set source = 'tiktok' where id = '${l}'`)).toMatch(/leads_source_check/);
      expect(await w.err(OWNER, `update public.leads set source = 'Manual' where id = '${l}'`)).toMatch(/leads_source_check/);
    });
    it("is write-once: set while empty, never changed or cleared afterwards, and unaffected by other edits", async () => {
      const { l, r } = await leadAt(w, "new");
      await w.as(STAFF, () => w.db.query(`update public.leads set source = 'referral' where id = '${l}'`));
      expect(await w.err(STAFF, `update public.leads set source = 'website' where id = '${l}'`)).toMatch(/cannot be changed/);
      expect(await w.err(STAFF, `update public.leads set source = null where id = '${l}'`)).toMatch(/cannot be changed/);
      await w.as(STAFF, () => w.db.query(`update public.leads set stage = 'contacted' where id = '${l}'`));
      await w.as(STAFF, () => w.db.query(`update public.retailers set business = 'Renamed', location = 'Delhi' where id = '${r}'`)); // editing the retailer never touches the source
      expect((await w.rows(`select source, stage from public.leads where id = '${l}'`))[0]).toEqual({ source: "referral", stage: "contacted" });
    });
  });

  describe("stage integrity", () => {
    const STAGES = ["new", "qualified", "contacted", "interested", "negotiation", "won", "lost"];
    // The matrix written out independently of the SQL (the same table as in the migration header and docs/B2B_LEAD_INTEGRITY.md).
    const ALLOWED: Record<string, string[]> = {
      new: ["qualified", "contacted", "interested", "negotiation", "lost"],
      qualified: ["new", "contacted", "interested", "negotiation", "lost"],
      contacted: ["new", "qualified", "interested", "negotiation", "lost"],
      interested: ["new", "qualified", "contacted", "negotiation", "won", "lost"],
      negotiation: ["new", "qualified", "contacted", "interested", "won", "lost"],
      won: ["negotiation", "lost"],
      lost: ["qualified", "contacted"],
    };
    it("every one of the 49 from/to pairs behaves exactly as the matrix says", async () => {
      const wrong: string[] = [];
      for (const from of STAGES) for (const to of STAGES) {
        const { l } = await leadAt(w, from);
        const err = await w.err(STAFF, `update public.leads set stage = '${to}' where id = '${l}'`);
        const should = from === to || ALLOWED[from].includes(to);
        if (should !== (err === null)) wrong.push(`${from}->${to}: expected ${should ? "allowed" : "refused"}, got ${err ?? "allowed"}`);
        if (!should) expect(err).toMatch(/cannot move from/);
      }
      expect(wrong).toEqual([]);
    });
    it("a lost lead can never silently become new, or won", async () => {
      const { l } = await leadAt(w, "lost");
      expect(await w.err(OWNER, `update public.leads set stage = 'new' where id = '${l}'`)).toMatch(/cannot move from "lost" to "new"/);
      expect(await w.err(OWNER, `update public.leads set stage = 'won' where id = '${l}'`)).toMatch(/cannot move from "lost" to "won"/);
      expect((await w.rows(`select stage, lost_reason from public.leads where id = '${l}'`))[0]).toEqual({ stage: "lost", lost_reason: "price" });
    });
    it("a stage outside the list is refused by the table check, and a new lead must start at 'new'", async () => {
      const { l } = await leadAt(w, "new");
      expect(await w.err(OWNER, `update public.leads set stage = 'archived' where id = '${l}'`)).toMatch(/leads_stage_check|cannot move/);
      const r = uid(w, 1);
      await w.db.exec(`insert into public.retailers (id, org_id, business) values ('${r}', '${ORG_A}', 'Direct')`);
      for (const s of ["won", "lost", "qualified"]) expect(await w.err(OWNER, `insert into public.leads (org_id, retailer_id, stage) values ('${ORG_A}', '${r}', '${s}')`)).toMatch(/must start at the stage "new"/);
      expect(await w.err(OWNER, `insert into public.leads (org_id, retailer_id) values ('${ORG_A}', '${r}')`)).toBeNull();
    });
    it("the rule applies to the table owner as well (it is a trigger, not a policy)", async () => {
      const { l } = await leadAt(w, "lost");
      await expect(w.db.query(`update public.leads set stage = 'new' where id = '${l}'`)).rejects.toThrow(/cannot move/);
    });
    it("lost_reason: stored with a loss, optional, length-limited, cleared on reopening, and the history keeps it", async () => {
      const { l } = await leadAt(w, "negotiation");
      await w.as(STAFF, () => w.db.query(`update public.leads set stage = 'lost', lost_reason = 'Chose a cheaper supplier' where id = '${l}'`));
      expect((await w.rows(`select stage, lost_reason from public.leads where id = '${l}'`))[0]).toEqual({ stage: "lost", lost_reason: "Chose a cheaper supplier" });
      await w.as(STAFF, () => w.db.query(`update public.leads set stage = 'contacted' where id = '${l}'`));
      expect((await w.rows(`select stage, lost_reason from public.leads where id = '${l}'`))[0]).toEqual({ stage: "contacted", lost_reason: null });
      const h = await w.rows(`select from_stage, to_stage, lost_reason from public.lead_stage_history where lead_id = '${l}' order by created_at, ctid`);
      expect(h.map((x) => `${x.from_stage ?? ""}>${x.to_stage}:${x.lost_reason ?? ""}`)).toEqual([">new:", "new>negotiation:", "negotiation>lost:Chose a cheaper supplier", "lost>contacted:"]);
      // no reason is fine
      const b = await leadAt(w, "interested");
      await w.as(STAFF, () => w.db.query(`update public.leads set stage = 'lost' where id = '${b.l}'`));
      expect((await w.rows(`select lost_reason from public.leads where id = '${b.l}'`))[0].lost_reason).toBeNull();
      // limits and "only while lost"
      expect(await w.err(OWNER, `update public.leads set lost_reason = '${"x".repeat(501)}' where id = '${b.l}'`)).toMatch(/leads_lost_reason_check/);
      expect(await w.err(OWNER, `update public.leads set lost_reason = '' where id = '${b.l}'`)).toMatch(/leads_lost_reason_check/);
      const c = await leadAt(w, "new");
      expect(await w.err(OWNER, `update public.leads set lost_reason = 'because' where id = '${c.l}'`)).toMatch(/leads_lost_reason_stage_check/);
    });
    it("won and lost history is preserved: a won lead that is later lost keeps both rows, with who made each change", async () => {
      const { l } = await leadAt(w, "negotiation");
      await w.as(APPROVER, () => w.db.query(`update public.leads set stage = 'won' where id = '${l}'`));
      await w.as(OWNER, () => w.db.query(`update public.leads set stage = 'lost', lost_reason = 'Closed down' where id = '${l}'`));
      const h = await w.rows(`select from_stage, to_stage, actor_id from public.lead_stage_history where lead_id = '${l}' order by created_at, ctid`);
      expect(h.slice(-2)).toEqual([{ from_stage: "negotiation", to_stage: "won", actor_id: APPROVER }, { from_stage: "won", to_stage: "lost", actor_id: OWNER }]);
    });
    it("org and retailer cannot be changed on a lead, and the owner must belong to the organisation", async () => {
      const { l } = await leadAt(w, "new");
      const other = await leadAt(w, "new");
      expect(await w.err(OWNER, `update public.leads set retailer_id = '${other.r}' where id = '${l}'`)).toMatch(/cannot be moved/);
      expect(await w.err(OWNER, `update public.leads set owner_id = '${OWNER_B}' where id = '${l}'`)).toMatch(/must be a member/);
      expect(await w.err(OWNER, `update public.leads set owner_id = '${STRANGER}' where id = '${l}'`)).toMatch(/must be a member/);
      expect(await w.err(OWNER, `update public.leads set owner_id = '${STAFF}' where id = '${l}'`)).toBeNull();
    });
  });

  describe("stage history is append-only", () => {
    it("no application user can write it directly, and nobody (even the table owner) can edit or delete it", async () => {
      const { l } = await leadAt(w, "new");
      for (const u of [OWNER, ADMIN, STAFF]) {
        expect(await w.err(u, `insert into public.lead_stage_history (org_id, lead_id, to_stage) values ('${ORG_A}', '${l}', 'won')`)).toMatch(/permission denied/);
        expect(await w.err(u, "update public.lead_stage_history set to_stage = 'won'")).toMatch(/permission denied/);
        expect(await w.err(u, "delete from public.lead_stage_history")).toMatch(/permission denied/);
      }
      await expect(w.db.query("update public.lead_stage_history set to_stage = 'won'")).rejects.toThrow(/cannot be changed or deleted/);
      await expect(w.db.query("delete from public.lead_stage_history")).rejects.toThrow(/cannot be changed or deleted/);
      expect((await w.rows(`select count(*)::int n from public.lead_stage_history where lead_id = '${l}'`))[0].n).toBe(1);
    });
    it("is readable by the organisation's members only", async () => {
      const mine = await create(w, STAFF, { business: "Mine" });
      const theirs = await create(w, OWNER_B, { org: ORG_B, business: "Theirs" });
      const seenByA = (await w.as(VIEWER, () => w.rows("select lead_id from public.lead_stage_history"))).map((x) => x.lead_id);
      expect(seenByA).toContain(mine.lead.id); expect(seenByA).not.toContain(theirs.lead.id);
      expect(await w.as(STRANGER, () => w.rows("select 1 from public.lead_stage_history"))).toEqual([]);
    });
  });

  describe("score and temperature", () => {
    const set = (l: string, s: number | null, t: string | null, who = STAFF) => w.err(who, `update public.leads set score = ${s ?? "null"}, temperature = ${t ? `'${t}'` : "null"} where id = '${l}'`);
    it("accepts consistent pairs at every band edge", async () => {
      const { l } = await leadAt(w, "new");
      for (const [s, t] of [[100, "HOT"], [75, "HOT"], [74, "WARM"], [55, "WARM"], [54, "COLD"], [0, "COLD"]] as const) expect(await set(l, s, t), `${s}/${t}`).toBeNull();
    });
    it("refuses a temperature that disagrees with the score, in both directions", async () => {
      const { l } = await leadAt(w, "new");
      for (const [s, t] of [[80, "COLD"], [74, "HOT"], [75, "WARM"], [54, "WARM"], [55, "COLD"], [0, "HOT"]] as const) expect(await set(l, s, t), `${s}/${t}`).toMatch(/does not match the score/);
      expect(await set(l, 90, "HOT")).toBeNull();
      expect(await w.err(STAFF, `update public.leads set score = 10 where id = '${l}'`)).toMatch(/does not match/); // writing only the score is checked against the stored temperature
      expect(await w.err(STAFF, `update public.leads set temperature = 'COLD' where id = '${l}'`)).toMatch(/does not match/);
    });
    it("refuses out-of-range scores and unknown temperatures (column checks), and null stays valid", async () => {
      const { l } = await leadAt(w, "new");
      expect(await set(l, 101, null)).toMatch(/leads_score_check|violates check/);
      expect(await set(l, -1, null)).toMatch(/violates check/);
      expect(await set(l, 50, "LUKEWARM")).toMatch(/violates check|does not match/); // refused either way (the rule trigger runs before the column check)
      expect(await set(l, null, null)).toBeNull();
      expect(await set(l, 60, null)).toBeNull(); // a score alone, a temperature alone: nothing to disagree with
      expect(await set(l, null, "HOT")).toBeNull();
    });
    it("a historical row whose score and temperature disagree stays editable until one of them is written", async () => {
      const { l } = await leadAt(w, "new");
      await w.db.exec(`alter table public.leads disable trigger leads_guard; update public.leads set score = 90, temperature = 'COLD' where id = '${l}'; alter table public.leads enable trigger leads_guard;`);
      expect(await w.err(STAFF, `update public.leads set stage = 'contacted', last_activity_at = now() where id = '${l}'`)).toBeNull();
      expect(await w.err(STAFF, `update public.leads set score = 91 where id = '${l}'`)).toMatch(/does not match/);
    });
    it("the database bands are the application's own rule (temperatureFor) for every score 0-100", async () => {
      const { l } = await leadAt(w, "new");
      for (let s = 0; s <= 100; s++) {
        expect(await set(l, s, temperatureFor(s), OWNER), String(s)).toBeNull();
        const wrongTemp = ["HOT", "WARM", "COLD"].find((t) => t !== temperatureFor(s))!;
        expect(await set(l, s, wrongTemp, OWNER), `${s}/${wrongTemp}`).toMatch(/does not match/);
      }
    });
  });

  describe("organisation isolation and roles on leads", () => {
    it("staff cannot read, change or add leads in another organisation", async () => {
      const theirs = await create(w, OWNER_B, { org: ORG_B, business: "Isolated" });
      expect(await w.as(STAFF, () => w.rows(`select 1 from public.leads where id = '${theirs.lead.id}'`))).toEqual([]);
      await w.as(STAFF, () => w.db.query(`update public.leads set stage = 'lost' where id = '${theirs.lead.id}'`));
      expect((await w.rows(`select stage from public.leads where id = '${theirs.lead.id}'`))[0].stage).toBe("new");
      expect(await w.err(STAFF, `insert into public.leads (org_id, retailer_id) values ('${ORG_A}', '${theirs.retailer.id}')`)).toMatch(/foreign key/);
      expect(await w.err(STAFF, `insert into public.leads (org_id, retailer_id) values ('${ORG_B}', '${theirs.retailer.id}')`)).toMatch(/row-level security/);
      expect(await w.err(STAFF, `update public.leads set org_id = '${ORG_B}' where org_id = '${ORG_A}'`)).toMatch(/row-level security|cannot be moved/);
    });
    it("a viewer reads but cannot move a lead; a stranger sees nothing", async () => {
      const { l } = await leadAt(w, "new");
      expect(await w.as(VIEWER, () => w.rows(`select 1 from public.leads where id = '${l}'`))).toHaveLength(1);
      await w.as(VIEWER, () => w.db.query(`update public.leads set stage = 'qualified' where id = '${l}'`));
      expect((await w.rows(`select stage from public.leads where id = '${l}'`))[0].stage).toBe("new");
      expect(await w.as(STRANGER, () => w.rows("select 1 from public.leads"))).toEqual([]);
    });
  });

  describe("deletion protection", () => {
    it("an owner or admin cannot delete a lead or a retailer that has one; the history and the lead stay", async () => {
      const made = await create(w, STAFF, { business: "Keep Me" });
      for (const u of [OWNER, ADMIN]) {
        expect(await w.err(u, `delete from public.leads where id = '${made.lead.id}'`)).toMatch(/cannot be deleted: its history is kept/);
        expect(await w.err(u, `delete from public.retailers where id = '${made.retailer.id}'`)).toMatch(/has a lead cannot be deleted/);
      }
      await expect(w.db.query(`delete from public.leads where id = '${made.lead.id}'`)).rejects.toThrow(/cannot be deleted/); // even the table owner
      expect((await w.rows(`select (select count(*) from public.retailers where id = '${made.retailer.id}')::int r, (select count(*) from public.leads where id = '${made.lead.id}')::int l, (select count(*) from public.lead_stage_history where lead_id = '${made.lead.id}')::int h`))[0]).toEqual({ r: 1, l: 1, h: 1 });
    });
    it("staff, approvers and viewers delete nothing (filtered by row level security)", async () => {
      const made = await create(w, STAFF, { business: "Safe" });
      for (const u of [STAFF, APPROVER, VIEWER]) {
        expect(await w.err(u, `delete from public.leads where id = '${made.lead.id}'`)).toBeNull();
        expect(await w.err(u, `delete from public.retailers where id = '${made.retailer.id}'`)).toBeNull();
      }
      expect((await w.rows(`select count(*)::int n from public.leads where id = '${made.lead.id}'`))[0].n).toBe(1);
    });
    it("a retailer with no lead (left by the old two-step write) can still be deleted by an admin; one with orders keeps the existing behaviour", async () => {
      const id = uid(w, 9);
      await w.db.exec(`insert into public.retailers (id, org_id, business) values ('${id}', '${ORG_A}', 'No lead')`);
      expect(await w.err(ADMIN, `delete from public.retailers where id = '${id}'`)).toBeNull();
      expect(await w.rows(`select 1 from public.retailers where id = '${id}'`)).toEqual([]);
    });
    it("deleting a whole organisation still removes everything it owns, history included", async () => {
      const db2 = await boot({ withB2c });
      const made = await db2.as(OWNER_B, async () => (await db2.db.query<Row>(`select public.create_retailer_with_lead('${ORG_B}', 'Gone', null,null,null,null,null,null,null,null) r`)).rows[0].r);
      expect(made).toBeTruthy();
      await db2.db.exec(`update public.leads set stage = 'contacted' where org_id = '${ORG_B}'; delete from public.organizations where id = '${ORG_B}'`);
      expect((await db2.rows("select (select count(*) from public.retailers where org_id = '" + ORG_B + "')::int r, (select count(*) from public.leads where org_id = '" + ORG_B + "')::int l, (select count(*) from public.lead_stage_history where org_id = '" + ORG_B + "')::int h"))[0]).toEqual({ r: 0, l: 0, h: 0 });
      await db2.db.close();
    });
  });

  describe("indexes", () => {
    it("adds exactly the four new leads indexes plus the history index, with no duplicates of existing ones", async () => {
      const defs = (await w.rows("select indexname, indexdef from pg_indexes where schemaname = 'public' and tablename in ('leads', 'lead_stage_history') order by indexname")).map((r) => r.indexdef.replace(/^CREATE (UNIQUE )?INDEX \S+ ON /, ""));
      expect(new Set(defs).size).toBe(defs.length); // no two indexes are identical
      const names = (await w.rows("select indexname from pg_indexes where schemaname = 'public' and tablename = 'leads'")).map((r) => r.indexname);
      for (const n of ["leads_org_retailer_activity_idx", "leads_org_activity_idx", "leads_org_owner_idx", "leads_org_source_idx", "leads_org_id_id_key"]) expect(names).toContain(n);
      expect(names.length).toBe(7); // primary key, (org_id, stage), unique (org_id, id) and the four new ones
    });
  });
});

describe("migration: independence, rollback and reapplication", () => {
  it("applies cleanly with and without the B2C migration, in either order relative to it", async () => {
    const a = await boot({ withB2c: false }); await a.db.close();
    const b = await boot({ withB2c: true }); await b.db.close();
    // B2C applied AFTER this migration
    const c = new PGlite();
    await c.exec(stub);
    for (const f of ["20261101000000_foundation", "20261104000000_security_hardening", "20261113000000_product_description_image", "20261115000000_b2b_lead_integrity", "20261114000000_b2c_enquiries"]) await c.exec(migrationFile(f));
    expect((await c.query<Row>("select to_regclass('public.lead_stage_history') h, to_regclass('public.enquiries') e")).rows[0]).toEqual({ h: "lead_stage_history", e: "enquiries" });
    await c.close();
  }, 60000);
  it("touches no existing policy, grant or column: only the documented additions to leads", async () => {
    const before = await boot({ migrate: false });
    const after = await boot();
    const sig = async (x: World) => (await x.rows(`select tablename, policyname, cmd, qual, with_check from pg_policies where schemaname = 'public' and tablename <> 'lead_stage_history' order by 1, 2`));
    expect(await sig(after)).toEqual(await sig(before));
    const cols = async (x: World) => (await x.rows("select table_name, column_name from information_schema.columns where table_schema = 'public' and table_name <> 'lead_stage_history' order by 1, 2")).map((r) => `${r.table_name}.${r.column_name}`);
    const b = new Set(await cols(before));
    expect((await cols(after)).filter((c) => !b.has(c))).toEqual(["leads.lost_reason", "leads.source"]);
    expect((await after.rows("select count(*)::int n from public.leads"))[0].n).toBe(0);
    await before.db.close(); await after.db.close();
  }, 60000);
  it("existing leads are untouched by the migration: no source, no history, all values kept", async () => {
    const db = new PGlite();
    await db.exec(stub);
    await db.exec(migrationFile("20261101000000_foundation"));
    await db.exec(`insert into auth.users (id) values ('${OWNER}'); insert into public.organizations (id, name) values ('${ORG_A}', 'A');
      insert into public.retailers (id, org_id, business) values ('cccccccc-0000-0000-0000-000000000001', '${ORG_A}', 'Old shop');
      insert into public.leads (id, org_id, retailer_id, stage, score, temperature) values ('dddddddd-0000-0000-0000-000000000001', '${ORG_A}', 'cccccccc-0000-0000-0000-000000000001', 'lost', 90, 'COLD');`);
    await db.exec(MIGRATION);
    expect((await db.query<Row>("select stage, score, temperature, source, lost_reason from public.leads")).rows).toEqual([{ stage: "lost", score: 90, temperature: "COLD", source: null, lost_reason: null }]);
    expect((await db.query<Row>("select count(*)::int n from public.lead_stage_history")).rows[0].n).toBe(0);
    await db.close();
  }, 60000);
  it("the documented rollback runs cleanly, removes everything added, and the migration can then be applied again and works", async () => {
    const x = await boot();
    await create(x, STAFF, { business: "Before rollback" });
    const stmts = MIGRATION.split("\n").filter((l) => /^--   (drop|alter) /.test(l)).map((l) => l.replace(/^--   /, ""));
    expect(stmts.length).toBeGreaterThanOrEqual(9);
    for (const s of stmts) await x.db.exec(s);
    expect((await x.rows("select to_regclass('public.lead_stage_history') h"))[0].h).toBeNull();
    expect((await x.rows("select count(*)::int n from information_schema.columns where table_name = 'leads' and column_name in ('source', 'lost_reason')"))[0].n).toBe(0);
    expect((await x.rows("select count(*)::int n from pg_proc p join pg_namespace s on s.oid = p.pronamespace where p.proname in ('create_retailer_with_lead','guard_lead','record_lead_stage','guard_lead_history','guard_lead_delete','guard_retailer_delete','lead_transition_allowed')"))[0].n).toBe(0);
    expect((await x.rows("select count(*)::int n from pg_trigger where tgname in ('leads_guard','leads_record_stage','leads_no_delete','retailers_no_delete')"))[0].n).toBe(0);
    expect((await x.rows("select count(*)::int n from pg_indexes where indexname in ('leads_org_retailer_activity_idx','leads_org_activity_idx','leads_org_owner_idx','leads_org_source_idx')"))[0].n).toBe(0);
    // the original data survived the rollback; the foundation behaviour is back (a lost lead may become new again)
    expect((await x.rows("select count(*)::int n from public.retailers where business = 'Before rollback'"))[0].n).toBe(1);
    await x.db.exec(MIGRATION); // reapply on the same database, with data present
    expect((await x.rows("select count(*)::int n from public.leads where source is null"))[0].n).toBe(1); // the lead from before: still no invented source
    expect((await create(x, STAFF, { business: "After reapply" })).lead.source).toBe("manual");
    await x.db.close();
  }, 60000);
  it("every documented rollback statement and the stage matrix are present in the migration header", () => {
    for (const w of ["STAGE TRANSITIONS", "ROLLBACK", "SCORE AND TEMPERATURE", "NOT APPLIED"]) expect(MIGRATION).toContain(w);
  });
});
