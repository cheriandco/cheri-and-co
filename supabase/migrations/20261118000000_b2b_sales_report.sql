-- Cheri & Co. -- B2B Lead Agent: sales reporting (milestone B-6).
--
-- STATUS: NOT APPLIED. Saved for review; the owner applies it in the Supabase SQL Editor AFTER the B-1 (20261115), B-3 (20261116) and B-4 (20261117) migrations,
-- because the report reads leads.source and lead_stage_history (B-1), tasks.lead_id and tasks.trigger_key (B-3) and lead_activities (B-4). Until it is applied the
-- report page and API answer "not set up yet"; nothing else changes.
--
-- Why a migration at all: the report needs counts grouped by stage, source, category, location and day. The Supabase client cannot GROUP BY, so without this the
-- app would have to download every lead, task and activity row to the server and count them there, which gets slower with every lead. One read-only function does
-- the counting inside the database and returns a few kilobytes of JSON. It stores nothing, copies no data and adds no table, index or column.
--
-- public.b2b_sales_report(p_org_id, p_from, p_to, p_stale_days, p_bucket) returns jsonb. It is SECURITY INVOKER: Row Level Security applies exactly as it does for the
-- tables, and the function also refuses a caller who is not a member of p_org_id. Every table read is filtered by org_id = p_org_id.
--   p_from / p_to   the date window (from inclusive, to EXCLUSIVE; NULL = unbounded). It applies to: the lead cohort (leads CREATED in the window: used for source
--                   analysis and conversion), the stage funnel and outcomes (stage history rows in the window) and sales activity (occurred_at in the window).
--                   The pipeline overview, ageing, pending-task workload and category / location sections are snapshots of the current state and ignore the window.
--   p_stale_days    the idle threshold (the app passes 14, the same as the B-3 stale-lead rule: last_activity_at older than now minus that many days).
--   p_bucket        'day', 'week' (Monday) or 'month': the grouping of the activity trend, in UTC.
-- NULL is kept apart from zero everywhere: a lead with no score is counted as 'unscored' (never as COLD), a NULL source is returned as a NULL source (never as
-- manual), a lead with no stage history has an unknown time in stage (never a guessed one), and a blank category or location comes back with a NULL key.
--
-- ROLLBACK:  drop function public.b2b_sales_report(uuid, timestamptz, timestamptz, integer, text);

create or replace function public.b2b_sales_report(
  p_org_id     uuid,
  p_from       timestamptz default null,
  p_to         timestamptz default null,
  p_stale_days integer default 14,
  p_bucket     text default 'week'
) returns jsonb
language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_now timestamptz := now();
  v_pipeline jsonb; v_sources jsonb; v_conversion jsonb; v_ageing jsonb; v_tasks jsonb; v_activity jsonb; v_category jsonb; v_location jsonb;
  v_category_total integer; v_location_total integer;
begin
  if p_org_id is null or not private.is_member(p_org_id) then
    raise exception 'You are not a member of this organisation.' using errcode = '42501';
  end if;
  if p_bucket not in ('day', 'week', 'month') then
    raise exception 'The bucket must be day, week or month.' using errcode = 'P0001';
  end if;
  if p_stale_days is null or p_stale_days < 1 then
    raise exception 'The stale threshold must be at least 1 day.' using errcode = 'P0001';
  end if;

  -- ---- pipeline overview (every lead, as of now) ----
  with lj as (
    select l.id, l.stage, l.created_at, l.source,
      case when l.score is null then 'unscored' when l.temperature in ('HOT', 'WARM', 'COLD') then l.temperature else 'other' end as tclass,
      lower(nullif(btrim(r.category), '')) as category_key, nullif(btrim(r.category), '') as category_label,
      lower(nullif(btrim(r.location), '')) as location_key, nullif(btrim(r.location), '') as location_label
    from public.leads l join public.retailers r on r.org_id = l.org_id and r.id = l.retailer_id
    where l.org_id = p_org_id)
  select jsonb_build_object('total', count(*), 'open', count(*) filter (where stage not in ('won', 'lost')), 'closed', count(*) filter (where stage in ('won', 'lost')),
    'by_stage', jsonb_build_object('new', count(*) filter (where stage = 'new'), 'qualified', count(*) filter (where stage = 'qualified'), 'contacted', count(*) filter (where stage = 'contacted'), 'interested', count(*) filter (where stage = 'interested'), 'negotiation', count(*) filter (where stage = 'negotiation'), 'won', count(*) filter (where stage = 'won'), 'lost', count(*) filter (where stage = 'lost')),
    'by_temperature', jsonb_build_object('HOT', count(*) filter (where tclass = 'HOT'), 'WARM', count(*) filter (where tclass = 'WARM'), 'COLD', count(*) filter (where tclass = 'COLD'), 'other', count(*) filter (where tclass = 'other'), 'unscored', count(*) filter (where tclass = 'unscored')))
    into v_pipeline from lj;

  -- ---- lead source analysis (leads created in the window; a NULL source stays NULL) ----
  with lj as (
    select l.id, l.stage, l.created_at, l.source,
      case when l.score is null then 'unscored' when l.temperature in ('HOT', 'WARM', 'COLD') then l.temperature else 'other' end as tclass,
      lower(nullif(btrim(r.category), '')) as category_key, nullif(btrim(r.category), '') as category_label,
      lower(nullif(btrim(r.location), '')) as location_key, nullif(btrim(r.location), '') as location_label
    from public.leads l join public.retailers r on r.org_id = l.org_id and r.id = l.retailer_id
    where l.org_id = p_org_id)
  select coalesce(jsonb_agg(jsonb_build_object('source', d.src, 'count', d.n, 'by_stage', jsonb_build_object('new', d.s_new, 'qualified', d.s_qualified, 'contacted', d.s_contacted, 'interested', d.s_interested, 'negotiation', d.s_negotiation, 'won', d.s_won, 'lost', d.s_lost), 'by_temperature', jsonb_build_object('HOT', d.t_HOT, 'WARM', d.t_WARM, 'COLD', d.t_COLD, 'other', d.t_other, 'unscored', d.t_unscored))
           order by d.n desc, d.src nulls last), '[]'::jsonb) into v_sources
  from (
    select source as src, count(*) as n,
      count(*) filter (where stage = 'new') as s_new,
      count(*) filter (where stage = 'qualified') as s_qualified,
      count(*) filter (where stage = 'contacted') as s_contacted,
      count(*) filter (where stage = 'interested') as s_interested,
      count(*) filter (where stage = 'negotiation') as s_negotiation,
      count(*) filter (where stage = 'won') as s_won,
      count(*) filter (where stage = 'lost') as s_lost,
      count(*) filter (where tclass = 'HOT') as t_HOT,
      count(*) filter (where tclass = 'WARM') as t_WARM,
      count(*) filter (where tclass = 'COLD') as t_COLD,
      count(*) filter (where tclass = 'other') as t_other,
      count(*) filter (where tclass = 'unscored') as t_unscored
    from lj where (p_from is null or created_at >= p_from) and (p_to is null or created_at < p_to) group by source
  ) d;

  -- ---- conversion (leads created in the window; history only where it exists) ----
  with cohort as (select l.id, l.stage from public.leads l where l.org_id = p_org_id and (p_from is null or l.created_at >= p_from) and (p_to is null or l.created_at < p_to)),
       ranks as (
         select h.lead_id, max(case h.to_stage when 'new' then 1 when 'qualified' then 2 when 'contacted' then 3 when 'interested' then 4 when 'negotiation' then 5 when 'won' then 6 else 0 end) as r
         from public.lead_stage_history h join cohort c on c.id = h.lead_id where h.org_id = p_org_id group by h.lead_id)
  select jsonb_build_object(
    'cohort_total', (select count(*) from cohort),
    'won', (select count(*) from cohort where stage = 'won'),
    'lost', (select count(*) from cohort where stage = 'lost'),
    'open', (select count(*) from cohort where stage not in ('won', 'lost')),
    'leads_with_history', (select count(*) from ranks),
    'leads_without_history', (select count(*) from cohort) - (select count(*) from ranks),
    'reached', jsonb_build_object('new', (select count(*) from ranks where r >= 1), 'qualified', (select count(*) from ranks where r >= 2), 'contacted', (select count(*) from ranks where r >= 3), 'interested', (select count(*) from ranks where r >= 4), 'negotiation', (select count(*) from ranks where r >= 5), 'won', (select count(*) from ranks where r >= 6)),
    'outcomes_in_window', jsonb_build_object(
      'won', (select count(distinct h.lead_id) from public.lead_stage_history h where h.org_id = p_org_id and h.to_stage = 'won' and (p_from is null or h.created_at >= p_from) and (p_to is null or h.created_at < p_to)),
      'lost', (select count(distinct h.lead_id) from public.lead_stage_history h where h.org_id = p_org_id and h.to_stage = 'lost' and (p_from is null or h.created_at >= p_from) and (p_to is null or h.created_at < p_to))))
    into v_conversion;

  -- ---- pipeline ageing (open leads, as of now) ----
  with o as (
    select l.id, l.stage, l.last_activity_at,
      (select max(h.created_at) from public.lead_stage_history h where h.org_id = p_org_id and h.lead_id = l.id and h.to_stage = l.stage) as entered_at,
      exists (select 1 from public.lead_activities a where a.org_id = p_org_id and a.lead_id = l.id) as has_interaction
    from public.leads l where l.org_id = p_org_id and l.stage not in ('won', 'lost')),
  d as (
    select o.*, case when o.entered_at is null then null else greatest(0, floor(extract(epoch from (v_now - o.entered_at)) / 86400))::int end as stage_days,
           greatest(0, floor(extract(epoch from (v_now - o.last_activity_at)) / 86400))::int as idle_days from o)
  select jsonb_build_object(
    'open_leads', count(*),
    'stale_days', p_stale_days,
    'stale', count(*) filter (where last_activity_at < v_now - make_interval(days => p_stale_days)),
    'without_logged_interaction', count(*) filter (where not has_interaction),
    'time_in_stage', jsonb_build_object('d0_7', count(*) filter (where stage_days between 0 and 7), 'd8_14', count(*) filter (where stage_days between 8 and 14),
      'd15_30', count(*) filter (where stage_days between 15 and 30), 'd31_plus', count(*) filter (where stage_days >= 31), 'unknown', count(*) filter (where entered_at is null)),
    'idle', jsonb_build_object('d0_7', count(*) filter (where idle_days between 0 and 7), 'd8_14', count(*) filter (where idle_days between 8 and 14),
      'd15_30', count(*) filter (where idle_days between 15 and 30), 'd31_plus', count(*) filter (where idle_days >= 31)),
    'avg_days_in_stage', jsonb_build_object('new', round(avg(stage_days) filter (where stage = 'new'), 1), 'qualified', round(avg(stage_days) filter (where stage = 'qualified'), 1), 'contacted', round(avg(stage_days) filter (where stage = 'contacted'), 1), 'interested', round(avg(stage_days) filter (where stage = 'interested'), 1), 'negotiation', round(avg(stage_days) filter (where stage = 'negotiation'), 1)))
    into v_ageing from d;

  -- ---- pending follow-up workload (lead tasks that are open or postponed, as of now) ----
  select jsonb_build_object(
    'pending', count(*),
    'overdue', count(*) filter (where t.due_at < v_now),
    'no_due_date', count(*) filter (where t.due_at is null),
    'due_next_7_days', count(*) filter (where t.due_at >= v_now and t.due_at < v_now + interval '7 days'),
    'oldest_overdue_days', max(floor(extract(epoch from (v_now - t.due_at)) / 86400)::int) filter (where t.due_at < v_now),
    'by_kind', jsonb_build_object('stage', count(*) filter (where t.trigger_key like 'stage:%'), 'stale', count(*) filter (where t.trigger_key = 'stale'),
      'manual', count(*) filter (where t.trigger_key is null)))
    into v_tasks
  from public.tasks t where t.org_id = p_org_id and t.lead_id is not null and t.status in ('open', 'postponed');

  -- ---- sales activity (interactions recorded by people, by when they happened) ----
  with a as (select x.type, x.occurred_at, x.lead_id from public.lead_activities x where x.org_id = p_org_id and (p_from is null or x.occurred_at >= p_from) and (p_to is null or x.occurred_at < p_to))
  select jsonb_build_object(
    'total', count(*), 'leads_touched', count(distinct lead_id),
    'by_type', jsonb_build_object('call', count(*) filter (where type = 'call'), 'whatsapp', count(*) filter (where type = 'whatsapp'), 'email', count(*) filter (where type = 'email'), 'meeting', count(*) filter (where type = 'meeting'), 'note', count(*) filter (where type = 'note'), 'follow_up_outcome', count(*) filter (where type = 'follow_up_outcome')),
    'trend', coalesce((select jsonb_agg(jsonb_build_object('bucket', to_char(b.bucket, 'YYYY-MM-DD'), 'total', b.n, 'by_type', jsonb_build_object('call', b.c_call, 'whatsapp', b.c_whatsapp, 'email', b.c_email, 'meeting', b.c_meeting, 'note', b.c_note, 'follow_up_outcome', b.c_follow_up_outcome)) order by b.bucket)
      from (select date_trunc(p_bucket, a2.occurred_at at time zone 'UTC') as bucket, count(*) as n,
              count(*) filter (where a2.type = 'call') as c_call,
      count(*) filter (where a2.type = 'whatsapp') as c_whatsapp,
      count(*) filter (where a2.type = 'email') as c_email,
      count(*) filter (where a2.type = 'meeting') as c_meeting,
      count(*) filter (where a2.type = 'note') as c_note,
      count(*) filter (where a2.type = 'follow_up_outcome') as c_follow_up_outcome
            from a a2 group by 1) b), '[]'::jsonb))
    into v_activity from a;

  -- ---- category and location (every lead, as of now; the 20 largest groups, the rest are counted in the total) ----
  with lj as (
    select l.id, l.stage, l.created_at, l.source,
      case when l.score is null then 'unscored' when l.temperature in ('HOT', 'WARM', 'COLD') then l.temperature else 'other' end as tclass,
      lower(nullif(btrim(r.category), '')) as category_key, nullif(btrim(r.category), '') as category_label,
      lower(nullif(btrim(r.location), '')) as location_key, nullif(btrim(r.location), '') as location_label
    from public.leads l join public.retailers r on r.org_id = l.org_id and r.id = l.retailer_id
    where l.org_id = p_org_id)
  select coalesce(jsonb_agg(jsonb_build_object('key', d.k, 'label', d.label, 'count', d.n, 'by_stage', jsonb_build_object('new', d.s_new, 'qualified', d.s_qualified, 'contacted', d.s_contacted, 'interested', d.s_interested, 'negotiation', d.s_negotiation, 'won', d.s_won, 'lost', d.s_lost), 'by_temperature', jsonb_build_object('HOT', d.t_HOT, 'WARM', d.t_WARM, 'COLD', d.t_COLD, 'other', d.t_other, 'unscored', d.t_unscored))
           order by d.n desc, d.label nulls last, d.k nulls last), '[]'::jsonb) into v_category
  from (
    select category_key as k, min(category_label) as label, count(*) as n,
      count(*) filter (where stage = 'new') as s_new,
      count(*) filter (where stage = 'qualified') as s_qualified,
      count(*) filter (where stage = 'contacted') as s_contacted,
      count(*) filter (where stage = 'interested') as s_interested,
      count(*) filter (where stage = 'negotiation') as s_negotiation,
      count(*) filter (where stage = 'won') as s_won,
      count(*) filter (where stage = 'lost') as s_lost,
      count(*) filter (where tclass = 'HOT') as t_HOT,
      count(*) filter (where tclass = 'WARM') as t_WARM,
      count(*) filter (where tclass = 'COLD') as t_COLD,
      count(*) filter (where tclass = 'other') as t_other,
      count(*) filter (where tclass = 'unscored') as t_unscored
    from lj group by category_key order by count(*) desc, min(category_label) nulls last, category_key nulls last limit 20
  ) d;
  with lj as (
    select l.id, l.stage, l.created_at, l.source,
      case when l.score is null then 'unscored' when l.temperature in ('HOT', 'WARM', 'COLD') then l.temperature else 'other' end as tclass,
      lower(nullif(btrim(r.category), '')) as category_key, nullif(btrim(r.category), '') as category_label,
      lower(nullif(btrim(r.location), '')) as location_key, nullif(btrim(r.location), '') as location_label
    from public.leads l join public.retailers r on r.org_id = l.org_id and r.id = l.retailer_id
    where l.org_id = p_org_id)
  select count(*) into v_category_total from (select distinct category_key from lj) x;

  with lj as (
    select l.id, l.stage, l.created_at, l.source,
      case when l.score is null then 'unscored' when l.temperature in ('HOT', 'WARM', 'COLD') then l.temperature else 'other' end as tclass,
      lower(nullif(btrim(r.category), '')) as category_key, nullif(btrim(r.category), '') as category_label,
      lower(nullif(btrim(r.location), '')) as location_key, nullif(btrim(r.location), '') as location_label
    from public.leads l join public.retailers r on r.org_id = l.org_id and r.id = l.retailer_id
    where l.org_id = p_org_id)
  select coalesce(jsonb_agg(jsonb_build_object('key', d.k, 'label', d.label, 'count', d.n, 'by_stage', jsonb_build_object('new', d.s_new, 'qualified', d.s_qualified, 'contacted', d.s_contacted, 'interested', d.s_interested, 'negotiation', d.s_negotiation, 'won', d.s_won, 'lost', d.s_lost), 'by_temperature', jsonb_build_object('HOT', d.t_HOT, 'WARM', d.t_WARM, 'COLD', d.t_COLD, 'other', d.t_other, 'unscored', d.t_unscored))
           order by d.n desc, d.label nulls last, d.k nulls last), '[]'::jsonb) into v_location
  from (
    select location_key as k, min(location_label) as label, count(*) as n,
      count(*) filter (where stage = 'new') as s_new,
      count(*) filter (where stage = 'qualified') as s_qualified,
      count(*) filter (where stage = 'contacted') as s_contacted,
      count(*) filter (where stage = 'interested') as s_interested,
      count(*) filter (where stage = 'negotiation') as s_negotiation,
      count(*) filter (where stage = 'won') as s_won,
      count(*) filter (where stage = 'lost') as s_lost,
      count(*) filter (where tclass = 'HOT') as t_HOT,
      count(*) filter (where tclass = 'WARM') as t_WARM,
      count(*) filter (where tclass = 'COLD') as t_COLD,
      count(*) filter (where tclass = 'other') as t_other,
      count(*) filter (where tclass = 'unscored') as t_unscored
    from lj group by location_key order by count(*) desc, min(location_label) nulls last, location_key nulls last limit 20
  ) d;
  with lj as (
    select l.id, l.stage, l.created_at, l.source,
      case when l.score is null then 'unscored' when l.temperature in ('HOT', 'WARM', 'COLD') then l.temperature else 'other' end as tclass,
      lower(nullif(btrim(r.category), '')) as category_key, nullif(btrim(r.category), '') as category_label,
      lower(nullif(btrim(r.location), '')) as location_key, nullif(btrim(r.location), '') as location_label
    from public.leads l join public.retailers r on r.org_id = l.org_id and r.id = l.retailer_id
    where l.org_id = p_org_id)
  select count(*) into v_location_total from (select distinct location_key from lj) x;

  return jsonb_build_object(
    'generated_at', v_now,
    'window', jsonb_build_object('from', p_from, 'to', p_to, 'bucket', p_bucket),
    'pipeline', v_pipeline, 'sources', v_sources, 'conversion', v_conversion, 'ageing', v_ageing || jsonb_build_object('tasks', v_tasks), 'activity', v_activity,
    'categories', jsonb_build_object('groups', v_category, 'distinct', v_category_total),
    'locations', jsonb_build_object('groups', v_location, 'distinct', v_location_total));
end $$;

revoke all on function public.b2b_sales_report(uuid, timestamptz, timestamptz, integer, text) from public, anon;
grant execute on function public.b2b_sales_report(uuid, timestamptz, timestamptz, integer, text) to authenticated;
