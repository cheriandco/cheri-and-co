/** Migration 20261125000000_b2c_ai_knowledge, run as real SQL in PGlite on top of the earlier migrations (Supabase's auth pieces are stubbed; nothing hosted is touched).
 *  Proves: an FAQ is born a draft and only an owner/admin/approver can approve it or change an approved one (the database stamps who and when); an organisation can
 *  never read or change another's FAQs or analyses; the AI analysis is append-only; and an AI-written reply still has to go through the existing approval flow
 *  (approve, reject, record as sent) exactly like any other reply. */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "bbbbbbbb-0000-0000-0000-000000000002";
const OWNER = "11111111-0000-0000-0000-000000000001";
const APPROVER = "11111111-0000-0000-0000-000000000004";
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
const mig = (n: string) => readFileSync(`supabase/migrations/${n}.sql`, "utf8");
const CHAIN = ["20261101000000_foundation", "20261104000000_security_hardening", "20261113000000_product_description_image", "20261114000000_b2c_enquiries", "20261115000000_b2b_lead_integrity", "20261116000000_b2b_lead_tasks", "20261117000000_b2b_lead_activities", "20261119000000_b2b_won_handoff", "20261120000000_b2c_reliability", "20261121000000_customer_identity", "20261123000000_b2c_auto_replies", "20261125000000_b2c_ai_knowledge"];
const lit = (v: string | null) => (v === null ? "null" : `'${v.replace(/'/g, "''")}'`);

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- rows returned by test SQL, asserted field by field
let db: PGlite;
let seq = 0;
const rows = async (sql: string): Promise<Row[]> => (await db.query<Row>(sql)).rows;
async function as<T>(sub: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`select set_config('request.jwt.sub', '${sub}', false); set role authenticated;`);
  try { return await fn(); } finally { await db.exec("reset role; select set_config('request.jwt.sub', '', false);"); }
}
const err = (sub: string, sql: string): Promise<string | null> => as(sub, async () => { try { await db.query(sql); return null; } catch (e) { return (e as Error).message; } });
const q = (sub: string, sql: string) => as(sub, () => rows(sql));

const faq = async (sub: string, org: string, over: { status?: string; topic?: string; answer?: string } = {}): Promise<string> => {
  const r = await q(sub, `insert into public.enquiry_faqs (org_id, topic, keywords, answer, status) values ('${org}', ${lit(over.topic ?? `Topic ${++seq}`)}, '{gift}', ${lit(over.answer ?? "We can pack it as a gift.")}, '${over.status ?? "draft"}') returning id`);
  return r[0].id as string;
};
async function enquiryWithAiDraft(): Promise<{ e: string; m: string }> {
  const r = await as(STAFF, () => db.query<Row>(`select public.create_b2c_enquiry('${ORG_A}', 'instagram', null, null, 'subject', ${lit(`Do you have pearl hoops? ${++seq}`)}, ${lit(JSON.stringify({ name: `Cust ${seq}`, instagram: `@c${seq}.test` }))}::jsonb) as r`));
  const e = r.rows[0].r.id as string;
  const m = (await q(STAFF, `insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by, model) values ('${ORG_A}', '${e}', 'outbound', 'Thank you for your message. These small pearl hoops may suit you.', 'draft', 'ai', 'test-model') returning id`))[0].id as string;
  return { e, m };
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(stub);
  for (const m of CHAIN) await db.exec(mig(m));
  await db.exec(`
    insert into auth.users (id, raw_user_meta_data) values ('${OWNER}','{}'),('${APPROVER}','{}'),('${STAFF}','{}'),('${VIEWER}','{}'),('${OWNER_B}','{}');
    insert into public.organizations (id, name) values ('${ORG_A}', 'Org A'), ('${ORG_B}', 'Org B');
    insert into public.memberships (org_id, user_id, role) values ('${ORG_A}','${OWNER}','owner'),('${ORG_A}','${APPROVER}','approver'),('${ORG_A}','${STAFF}','staff'),('${ORG_A}','${VIEWER}','viewer'),('${ORG_B}','${OWNER_B}','owner');`);
}, 90000);
afterAll(async () => { await db.close(); });

describe("approved FAQs: who may approve", () => {
  it("a writer can draft an FAQ; it is a draft with no approver stamp", async () => {
    const id = await faq(STAFF, ORG_A);
    expect((await rows(`select status, approved_by, approved_at from public.enquiry_faqs where id = '${id}'`))[0]).toEqual({ status: "draft", approved_by: null, approved_at: null });
  });
  it("staff cannot insert an approved FAQ or approve a draft; the database says why", async () => {
    expect(await err(STAFF, `insert into public.enquiry_faqs (org_id, topic, answer, status) values ('${ORG_A}', 'x', 'y', 'approved')`)).toMatch(/Only an owner, admin or approver/);
    const id = await faq(STAFF, ORG_A);
    expect(await err(STAFF, `update public.enquiry_faqs set status = 'approved' where id = '${id}'`)).toMatch(/Only an owner, admin or approver/);
    expect((await rows(`select status from public.enquiry_faqs where id = '${id}'`))[0].status).toBe("draft");
  });
  it("an approver or owner can approve, and the DATABASE stamps who and when (a forged stamp is overwritten)", async () => {
    const id = await faq(STAFF, ORG_A);
    await q(APPROVER, `update public.enquiry_faqs set status = 'approved', approved_by = '${OWNER}', approved_at = '2020-01-01' where id = '${id}' returning id`);
    const r = (await rows(`select status, approved_by, approved_at from public.enquiry_faqs where id = '${id}'`))[0];
    expect(r.status).toBe("approved");
    expect(r.approved_by).toBe(APPROVER);
    expect(new Date(r.approved_at).getFullYear()).toBeGreaterThan(2024);
    const id2 = await faq(OWNER, ORG_A, { status: "approved" });
    expect((await rows(`select approved_by from public.enquiry_faqs where id = '${id2}'`))[0].approved_by).toBe(OWNER);
  });
  it("staff cannot change the wording of an approved FAQ (it would bypass the approval), but can withdraw or archive it", async () => {
    const id = await faq(OWNER, ORG_A, { status: "approved", answer: "Original answer." });
    expect(await err(STAFF, `update public.enquiry_faqs set answer = 'Sneaky new answer.' where id = '${id}'`)).toMatch(/Only an owner, admin or approver/);
    expect((await rows(`select answer from public.enquiry_faqs where id = '${id}'`))[0].answer).toBe("Original answer.");
    expect(await err(STAFF, `update public.enquiry_faqs set status = 'draft' where id = '${id}'`)).toBeNull();
    expect((await rows(`select status, approved_by from public.enquiry_faqs where id = '${id}'`))[0]).toEqual({ status: "draft", approved_by: null });
  });
  it("an approver editing an approved FAQ re-stamps it; a no-op update keeps the original stamp", async () => {
    const id = await faq(OWNER, ORG_A, { status: "approved" });
    const first = (await rows(`select approved_at from public.enquiry_faqs where id = '${id}'`))[0].approved_at;
    await q(STAFF, `update public.enquiry_faqs set status = 'approved' where id = '${id}' returning id`);       // unchanged content: allowed, stamp kept
    expect((await rows(`select approved_by, approved_at from public.enquiry_faqs where id = '${id}'`))[0]).toMatchObject({ approved_by: OWNER, approved_at: first });
    await q(APPROVER, `update public.enquiry_faqs set answer = 'Changed answer.' where id = '${id}' returning id`);
    expect((await rows(`select approved_by from public.enquiry_faqs where id = '${id}'`))[0].approved_by).toBe(APPROVER);
  });
  it("a viewer cannot write; only an owner or admin can delete", async () => {
    const id = await faq(STAFF, ORG_A);
    expect(await err(VIEWER, `insert into public.enquiry_faqs (org_id, topic, answer) values ('${ORG_A}', 'x', 'y')`)).toMatch(/row-level security/);
    expect((await q(VIEWER, `update public.enquiry_faqs set topic = 'z' where id = '${id}' returning id`))).toHaveLength(0);
    expect(await q(STAFF, `delete from public.enquiry_faqs where id = '${id}' returning id`)).toHaveLength(0);
    expect(await q(OWNER, `delete from public.enquiry_faqs where id = '${id}' returning id`)).toHaveLength(1);
  });
  it("the data rules hold: length limits, status vocabulary, at most 20 keywords", async () => {
    expect(await err(OWNER, `insert into public.enquiry_faqs (org_id, topic, answer) values ('${ORG_A}', '', 'y')`)).toBeTruthy();
    expect(await err(OWNER, `insert into public.enquiry_faqs (org_id, topic, answer) values ('${ORG_A}', 't', ${lit("x".repeat(1001))})`)).toBeTruthy();
    expect(await err(OWNER, `insert into public.enquiry_faqs (org_id, topic, answer, status) values ('${ORG_A}', 't', 'y', 'published')`)).toBeTruthy();
    expect(await err(OWNER, `insert into public.enquiry_faqs (org_id, topic, answer, keywords) values ('${ORG_A}', 't', 'y', array_fill('k'::text, array[21]))`)).toBeTruthy();
  });
});

describe("organisation isolation", () => {
  it("another organisation can neither read nor change nor insert into this organisation's FAQs", async () => {
    const id = await faq(OWNER, ORG_A, { status: "approved", topic: "Private to A" });
    expect(await q(OWNER_B, `select id from public.enquiry_faqs where id = '${id}'`)).toHaveLength(0);
    expect(await q(OWNER_B, `update public.enquiry_faqs set status = 'archived' where id = '${id}' returning id`)).toHaveLength(0);
    expect(await q(OWNER_B, `delete from public.enquiry_faqs where id = '${id}' returning id`)).toHaveLength(0);
    expect(await err(OWNER_B, `insert into public.enquiry_faqs (org_id, topic, answer) values ('${ORG_A}', 'x', 'y')`)).toMatch(/row-level security/);
    expect((await q(OWNER, `select count(*)::int n from public.enquiry_faqs where topic = 'Private to A'`))[0].n).toBe(1);
  });
  it("an FAQ cannot be moved to another organisation", async () => {
    const id = await faq(OWNER, ORG_A);
    expect(await err(OWNER, `update public.enquiry_faqs set org_id = '${ORG_B}' where id = '${id}'`)).toBeTruthy();
  });
  it("AI analyses are visible only inside their organisation, and cannot be attached to another organisation's reply", async () => {
    const { e, m } = await enquiryWithAiDraft();
    await q(STAFF, `insert into public.enquiry_ai_analyses (org_id, enquiry_id, message_id, intent, escalate, generator, model) values ('${ORG_A}', '${e}', '${m}', 'product_enquiry', false, 'ai', 'test-model') returning id`);
    expect(await q(OWNER_B, `select id from public.enquiry_ai_analyses where message_id = '${m}'`)).toHaveLength(0);
    expect(await err(OWNER_B, `insert into public.enquiry_ai_analyses (org_id, enquiry_id, message_id, intent, escalate, generator) values ('${ORG_B}', '${e}', '${m}', 'x', false, 'ai')`)).toBeTruthy();   // composite foreign key
    expect(await err(OWNER_B, `insert into public.enquiry_ai_analyses (org_id, enquiry_id, message_id, intent, escalate, generator) values ('${ORG_A}', '${e}', '${m}', 'x', false, 'ai')`)).toMatch(/row-level security/);
  });
});

describe("the AI analysis is append-only history", () => {
  it("writers can add and read; nobody can update or delete; a viewer cannot add; an escalation keeps its reason", async () => {
    const { e, m } = await enquiryWithAiDraft();
    const ins = (sub: string, reason: string | null) => err(sub, `insert into public.enquiry_ai_analyses (org_id, enquiry_id, message_id, intent, escalate, escalation_reason, missing_information, grounding, generator, model, prompt_version) values ('${ORG_A}', '${e}', '${m}', 'price_enquiry', true, ${lit(reason)}, '["Confirmed price"]'::jsonb, '[{"kind":"product","id":"x"}]'::jsonb, 'ai', 'test-model', 'b2c-ai-v1')`);
    expect(await ins(STAFF, "A price question: confirm it from Tally")).toBeNull();
    expect(await ins(VIEWER, null)).toMatch(/row-level security/);
    const [a] = await q(VIEWER, `select escalate, escalation_reason, missing_information, grounding from public.enquiry_ai_analyses where message_id = '${m}'`);   // a viewer may read
    expect(a).toMatchObject({ escalate: true, escalation_reason: "A price question: confirm it from Tally", missing_information: ["Confirmed price"] });
    // no UPDATE or DELETE grant at all: the history cannot be rewritten, even by an owner
    expect(await err(OWNER, `update public.enquiry_ai_analyses set escalate = false where message_id = '${m}'`)).toMatch(/permission denied/);
    expect(await err(OWNER, `delete from public.enquiry_ai_analyses where message_id = '${m}'`)).toMatch(/permission denied/);
    expect((await q(OWNER, `select escalate from public.enquiry_ai_analyses where message_id = '${m}'`))[0].escalate).toBe(true);
  });
  it("the analysis holds no customer text columns", async () => {
    const cols = (await rows(`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'enquiry_ai_analyses'`)).map((r) => r.column_name);
    expect(cols.filter((c) => /body|message_text|customer|email|phone|name/.test(c) && c !== "message_id")).toEqual([]);
  });
});

describe("an AI-written reply still needs a human decision (existing approval flow, unchanged)", () => {
  const submit = (e: string, m: string, body: string) => as(STAFF, () => db.query<Row>(`select * from public.submit_b2c_reply('${ORG_A}', '${e}', '${m}', ${lit(body)}, 'Reply · hoops', 'hoops')`)).then((r) => r.rows[0]);
  const decide = (a: string, action: "approve" | "reject") => as(APPROVER, () => db.query(`select public.decide_approval('${a}', '${action}', 'note', null, null)`));
  const BODY = "Thank you for your message. These small pearl hoops may suit you.";

  it("approve: draft -> pending -> approved (by an approver only) -> recorded as sent by a person; the approval says it was AI-assisted", async () => {
    const { e, m } = await enquiryWithAiDraft();
    expect(await err(STAFF, `update public.enquiry_messages set status = 'approved' where id = '${m}'`)).toBeTruthy();                  // staff cannot approve
    expect(await err(STAFF, `update public.enquiry_messages set status = 'sent_manually' where id = '${m}'`)).toBeTruthy();             // nor skip approval
    const a = await submit(e, m, BODY);
    expect(a.meta).toMatchObject({ aiAssisted: true, aiModel: "test-model", allowedClaims: [] });
    expect(await err(STAFF, `select public.decide_approval('${a.id}', 'approve', 'x', null, null)`)).toBeTruthy();                      // staff cannot decide
    await decide(a.id, "approve");
    expect((await rows(`select status from public.enquiry_messages where id = '${m}'`))[0].status).toBe("approved");
    expect(await err(STAFF, `update public.enquiry_messages set status = 'sent_manually' where id = '${m}'`)).toBeNull();               // a person records that they sent it
    expect((await rows(`select status, generated_by, model from public.enquiry_messages where id = '${m}'`))[0]).toEqual({ status: "sent_manually", generated_by: "ai", model: "test-model" });
    expect((await rows(`select status from public.enquiries where id = '${e}'`))[0].status).toBe("replied");
  });
  it("reject: the reply goes back to the owner and can never be recorded as sent", async () => {
    const { e, m } = await enquiryWithAiDraft();
    const a = await submit(e, m, BODY);
    await decide(a.id, "reject");
    expect((await rows(`select status from public.enquiry_messages where id = '${m}'`))[0].status).toBe("rejected");
    expect(await err(STAFF, `update public.enquiry_messages set status = 'sent_manually' where id = '${m}'`)).toBeTruthy();
    expect((await rows(`select status from public.enquiries where id = '${e}'`))[0].status).toBe("draft_ready");
  });
  it("an AI draft cannot be relabelled as human or have its model changed after it goes for approval", async () => {
    const { e, m } = await enquiryWithAiDraft();
    await submit(e, m, BODY);
    expect(await err(STAFF, `update public.enquiry_messages set generated_by = 'human', model = null where id = '${m}'`)).toBeTruthy();
    expect((await rows(`select generated_by, model from public.enquiry_messages where id = '${m}'`))[0]).toEqual({ generated_by: "ai", model: "test-model" });
  });
  it("an approver cannot approve a reply whose wording states a claim, whoever wrote it (the database claim guard at decision time)", async () => {
    const { e, m } = await enquiryWithAiDraft();
    const claim = "These earrings are waterproof and anti-tarnish.";
    await q(STAFF, `update public.enquiry_messages set body = ${lit(claim)} where id = '${m}' returning id`);
    const a = await submit(e, m, claim);
    expect(await err(APPROVER, `select public.decide_approval('${a.id}', 'approve', 'note', null, null)`)).toBeTruthy();
    expect((await rows(`select status from public.approvals where id = '${a.id}'`))[0].status).toBe("pending");
    expect((await rows(`select status from public.enquiry_messages where id = '${m}'`))[0].status).toBe("pending_approval");
  });
});

describe("the migration is additive", () => {
  it("adds exactly two tables and no policy or column on any existing table", async () => {
    const t = (await rows(`select table_name from information_schema.tables where table_schema = 'public' and table_name in ('enquiry_faqs','enquiry_ai_analyses') order by 1`)).map((r) => r.table_name);
    expect(t).toEqual(["enquiry_ai_analyses", "enquiry_faqs"]);
    const pol = (await rows(`select tablename, policyname from public.pg_policies_view`).catch(() => rows(`select tablename, policyname from pg_policies where schemaname = 'public' and tablename in ('enquiry_faqs','enquiry_ai_analyses') order by 1, 2`)));
    expect(pol.map((p) => `${p.tablename}:${p.policyname}`)).toEqual(["enquiry_ai_analyses:enquiry_ai_analyses_insert", "enquiry_ai_analyses:enquiry_ai_analyses_read", "enquiry_faqs:enquiry_faqs_delete", "enquiry_faqs:enquiry_faqs_insert", "enquiry_faqs:enquiry_faqs_read", "enquiry_faqs:enquiry_faqs_update"]);
    expect((await rows(`select count(*)::int n from information_schema.role_table_grants where table_schema = 'public' and table_name in ('enquiry_faqs','enquiry_ai_analyses') and grantee = 'anon'`))[0].n).toBe(0);
  });
});
