/** CRM assignment against the real migrations in PGlite: a writer can set a task's assignee and a lead's owner, a viewer cannot, and no trigger or policy gets in the way.
 *  Also records the schema fact the application rule depends on: the database only requires the assignee to be an existing user, not a member of the organisation,
 *  which is why src/services/assignment.ts checks membership itself. */
import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ORG = "aaaaaaaa-0000-0000-0000-000000000001";
const STAFF = "11111111-0000-0000-0000-000000000001";
const VIEWER = "11111111-0000-0000-0000-000000000002";
const MATE = "11111111-0000-0000-0000-000000000003";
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
let db: PGlite;
async function as<T>(sub: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`select set_config('request.jwt.sub', '${sub}', false); set role authenticated;`);
  try { return await fn(); } finally { await db.exec("reset role; select set_config('request.jwt.sub', '', false);"); }
}
const rowsUpdated = (sub: string, sql: string) => as(sub, async () => (await db.query(sql)).rows.length);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(stub);
  const files = ["20261101000000_foundation", "20261104000000_security_hardening", "20261113000000_product_description_image", "20261114000000_b2c_enquiries", "20261115000000_b2b_lead_integrity", "20261116000000_b2b_lead_tasks", "20261117000000_b2b_lead_activities"];
  expect(readdirSync("supabase/migrations")).toEqual(expect.arrayContaining(files.map((f) => `${f}.sql`)));
  for (const f of files) await db.exec(readFileSync(`supabase/migrations/${f}.sql`, "utf8"));
  await db.exec(`
    insert into auth.users (id, raw_user_meta_data) values ('${STAFF}','{}'),('${VIEWER}','{}'),('${MATE}','{}');
    insert into public.organizations (id, name) values ('${ORG}', 'Org');
    insert into public.memberships (org_id, user_id, role) values ('${ORG}','${STAFF}','staff'),('${ORG}','${VIEWER}','viewer'),('${ORG}','${MATE}','staff');
    insert into public.retailers (id, org_id, business) values ('b0000000-0000-4000-8000-000000000001', '${ORG}', 'Shop');
    insert into public.leads (id, org_id, retailer_id, stage) values ('c0000000-0000-4000-8000-000000000001', '${ORG}', 'b0000000-0000-4000-8000-000000000001', 'new');
    insert into public.tasks (id, org_id, title) values ('d0000000-0000-4000-8000-000000000001', '${ORG}', 'Task');`);
}, 60000);
afterAll(async () => { await db.close(); });

describe("assignment under the real policies and triggers", () => {
  it("a staff member can assign a task and set a lead owner (to themselves or a colleague, as far as the database goes)", async () => {
    expect(await rowsUpdated(STAFF, `update public.tasks set assignee_id = '${STAFF}' where id = 'd0000000-0000-4000-8000-000000000001' returning id`)).toBe(1);
    expect(await rowsUpdated(STAFF, `update public.tasks set assignee_id = '${MATE}' where id = 'd0000000-0000-4000-8000-000000000001' returning id`)).toBe(1);
    expect(await rowsUpdated(STAFF, `update public.leads set owner_id = '${STAFF}' where id = 'c0000000-0000-4000-8000-000000000001' returning id`)).toBe(1);
    expect(await rowsUpdated(STAFF, `update public.leads set owner_id = null where id = 'c0000000-0000-4000-8000-000000000001' returning id`)).toBe(1);
  });
  it("a viewer changes nothing", async () => {
    expect(await rowsUpdated(VIEWER, `update public.tasks set assignee_id = '${VIEWER}' returning id`)).toBe(0);
    expect(await rowsUpdated(VIEWER, `update public.leads set owner_id = '${VIEWER}' returning id`)).toBe(0);
  });
  it("the database alone would accept any existing user as assignee, which is why the application checks membership (src/services/assignment.ts)", async () => {
    await db.exec(`insert into auth.users (id, raw_user_meta_data) values ('99999999-0000-4000-8000-000000000009','{}')`);
    expect(await rowsUpdated(STAFF, `update public.tasks set assignee_id = '99999999-0000-4000-8000-000000000009' returning id`)).toBe(1);
  });
});
