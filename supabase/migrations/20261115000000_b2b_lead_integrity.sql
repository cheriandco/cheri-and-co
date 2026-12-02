-- Cheri & Co. -- B2B Lead Agent: data integrity foundation (milestone B-1).
--
-- STATUS: NOT APPLIED. Saved for review; the owner applies it in the Supabase SQL Editor. It depends only on the foundation migration
-- (retailers, leads, the private.* role helpers, private.append_only). It does NOT depend on the B2C enquiries migration (20261114...), in either order.
-- The application keeps working before this is applied: creating a retailer falls back to the old two-step write (see src/services/live.ts).
--
-- What it adds (no existing policy, grant or column is changed; no existing row is rewritten):
--   * public.leads.source       where a lead came from. NULL for every existing lead (nothing is guessed). Write-once: set while NULL, never changed after.
--   * public.leads.lost_reason  why a lead was lost (optional, 1-500 characters, only while the stage is 'lost').
--   * public.leads unique (org_id, id)   so the history table can point at a lead with a composite foreign key.
--   * public.lead_stage_history  an append-only record of every stage change from now on (who, when, from, to, lost reason). Earlier changes are not invented.
--   * private.guard_lead()       trigger on leads, for EVERY role: stage transition matrix, valid insert, score/temperature consistency, owner must belong to the
--                                organisation, org and retailer cannot be moved, source is write-once, lost_reason cleared on reopening.
--   * private.record_lead_stage() trigger that writes the history row in the same transaction.
--   * deletion protection        a lead cannot be deleted, and a retailer that has a lead cannot be deleted (the history is kept). Only deleting the whole
--                                organisation removes them (by cascade). A retailer with no lead (an old failed first write) can still be deleted.
--   * public.create_retailer_with_lead(...)  creates a retailer and its first lead (stage 'new') in ONE transaction; a retry with the same id changes nothing.
--   * indexes for the queries the application actually runs.
--
-- STAGE TRANSITIONS (matrix; the same stage again is always allowed):
--     from \ to      new  qualified  contacted  interested  negotiation  won  lost
--     new             .      yes        yes        yes          yes       no   yes
--     qualified      yes      .         yes        yes          yes       no   yes
--     contacted      yes     yes         .         yes          yes       no   yes
--     interested     yes     yes        yes         .           yes       yes  yes
--     negotiation    yes     yes        yes        yes           .        yes  yes
--     won             no      no         no         no          yes        .   yes
--     lost            no     yes        yes         no           no        no   .
--   An open stage is new, qualified, contacted, interested or negotiation. Open stages move freely among themselves (forward or back: a correction is a normal
--   thing). 'won' can only be reached from interested or negotiation. A won lead can be reopened to negotiation or marked lost. A lost lead can only be reopened
--   to qualified or contacted (never straight back to 'new', never to won); reopening clears lost_reason, and the history row keeps it.
--   A new lead must start at 'new'.
-- SCORE AND TEMPERATURE: score 0-100 and temperature HOT/WARM/COLD already had column checks. New here: when BOTH are set and either one changes, they must agree
--   with the rule the application already uses (src/lib/agent-logic.ts temperatureFor): score >= 75 HOT, >= 55 WARM, otherwise COLD. A row whose score or temperature
--   is NULL stays valid, and an old row that disagrees is left alone until someone changes its score or temperature. No scoring formula is added.
--
-- ROLLBACK (removes the history table and the new columns; run in this order):
--   drop function public.create_retailer_with_lead(uuid, text, text, text, text, text, text, text, text, text, text, uuid);
--   drop table public.lead_stage_history;
--   drop function private.guard_lead_history();
--   drop trigger leads_guard on public.leads;
--   drop trigger leads_record_stage on public.leads;
--   drop trigger leads_no_delete on public.leads;
--   drop trigger retailers_no_delete on public.retailers;
--   drop function private.guard_lead(), private.record_lead_stage(), private.guard_lead_delete(), private.guard_retailer_delete(), private.lead_transition_allowed(text, text);
--   drop index public.leads_org_retailer_activity_idx, public.leads_org_activity_idx, public.leads_org_owner_idx, public.leads_org_source_idx;
--   alter table public.leads drop constraint leads_org_id_id_key, drop constraint leads_source_check, drop constraint leads_lost_reason_check, drop constraint leads_lost_reason_stage_check;
--   alter table public.leads drop column source, drop column lost_reason;

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------
alter table public.leads
  add column source      text,
  add column lost_reason text;

alter table public.leads
  add constraint leads_source_check check (source is null or source in ('manual', 'meta_ads', 'google_ads', 'referral', 'field_sales', 'website', 'other')),
  add constraint leads_lost_reason_check check (lost_reason is null or char_length(lost_reason) between 1 and 500),
  add constraint leads_lost_reason_stage_check check (lost_reason is null or stage = 'lost'),
  add constraint leads_org_id_id_key unique (org_id, id);

-- ---------------------------------------------------------------------------
-- Indexes. Existing: (org_id, stage). The foreign key to retailers is served by retailers' own unique (org_id, id) on the parent side; this one serves the child side
-- and "the latest lead of one retailer" (org, retailer, newest first).
-- ---------------------------------------------------------------------------
create index leads_org_retailer_activity_idx on public.leads (org_id, retailer_id, last_activity_at desc);
create index leads_org_activity_idx          on public.leads (org_id, last_activity_at desc);
create index leads_org_owner_idx             on public.leads (org_id, owner_id) where owner_id is not null;
create index leads_org_source_idx            on public.leads (org_id, source) where source is not null;

-- ---------------------------------------------------------------------------
-- The stage history (append-only)
-- ---------------------------------------------------------------------------
create table public.lead_stage_history (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organizations (id) on delete cascade,
  lead_id     uuid not null,
  from_stage  text check (from_stage is null or from_stage in ('new', 'qualified', 'contacted', 'interested', 'negotiation', 'won', 'lost')),
  to_stage    text not null check (to_stage in ('new', 'qualified', 'contacted', 'interested', 'negotiation', 'won', 'lost')),
  lost_reason text check (lost_reason is null or char_length(lost_reason) between 1 and 500),
  actor_id    uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  foreign key (org_id, lead_id) references public.leads (org_id, id) on delete cascade
);
create index lead_stage_history_lead_idx on public.lead_stage_history (org_id, lead_id, created_at desc);

alter table public.lead_stage_history enable row level security;
revoke all on public.lead_stage_history from anon, authenticated;
grant select on public.lead_stage_history to authenticated;
create policy lead_stage_history_read on public.lead_stage_history for select to authenticated using (private.is_member(org_id));

-- ---------------------------------------------------------------------------
-- Rules (triggers fire for every role, including the table owner)
-- ---------------------------------------------------------------------------
create or replace function private.lead_transition_allowed(f text, t text) returns boolean
language sql immutable set search_path = ''
as $$
  select case
    when f = t then true
    when f in ('new', 'qualified', 'contacted', 'interested', 'negotiation') then
      case when t = 'lost' then true
           when t = 'won' then f in ('interested', 'negotiation')
           else t in ('new', 'qualified', 'contacted', 'interested', 'negotiation') end
    when f = 'won'  then t in ('negotiation', 'lost')
    when f = 'lost' then t in ('qualified', 'contacted')
    else false
  end
$$;

create or replace function private.guard_lead() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare band text;
begin
  if tg_op = 'INSERT' then
    if new.stage <> 'new' then
      raise exception 'A new lead must start at the stage "new".' using errcode = 'P0001';
    end if;
    if new.score is not null and new.temperature is not null then
      band := case when new.score >= 75 then 'HOT' when new.score >= 55 then 'WARM' else 'COLD' end;
      if new.temperature <> band then
        raise exception 'The temperature % does not match the score %.', new.temperature, new.score using errcode = 'P0001';
      end if;
    end if;
    if new.owner_id is not null
       and not exists (select 1 from public.memberships m where m.org_id = new.org_id and m.user_id = new.owner_id) then
      raise exception 'The owner of a lead must be a member of the organisation.' using errcode = 'P0001';
    end if;
    return new;
  end if;

  -- UPDATE
  if new.org_id <> old.org_id or new.retailer_id <> old.retailer_id then
    raise exception 'A lead cannot be moved to another organisation or retailer.' using errcode = 'P0001';
  end if;
  if old.source is not null and new.source is distinct from old.source then
    raise exception 'The lead source cannot be changed once it is recorded.' using errcode = 'P0001';
  end if;
  if new.stage is distinct from old.stage then
    if not private.lead_transition_allowed(old.stage, new.stage) then
      raise exception 'A lead cannot move from "%" to "%".', old.stage, new.stage using errcode = 'P0001';
    end if;
    if new.stage <> 'lost' then new.lost_reason := null; end if; -- reopening clears it; the history row keeps it
  end if;
  -- Score and temperature must agree when both are set and one of them is being written (the rule in src/lib/agent-logic.ts temperatureFor).
  if new.score is not null and new.temperature is not null
     and (new.score is distinct from old.score or new.temperature is distinct from old.temperature) then
    band := case when new.score >= 75 then 'HOT' when new.score >= 55 then 'WARM' else 'COLD' end;
    if new.temperature <> band then
      raise exception 'The temperature % does not match the score %.', new.temperature, new.score using errcode = 'P0001';
    end if;
  end if;
  -- An owner must belong to the lead's organisation (a member can be picked, a stranger cannot).
  if new.owner_id is not null and new.owner_id is distinct from old.owner_id
     and not exists (select 1 from public.memberships m where m.org_id = new.org_id and m.user_id = new.owner_id) then
    raise exception 'The owner of a lead must be a member of the organisation.' using errcode = 'P0001';
  end if;
  return new;
end $$;

create trigger leads_guard before insert or update on public.leads
  for each row execute function private.guard_lead();

create or replace function private.record_lead_stage() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.lead_stage_history (org_id, lead_id, from_stage, to_stage, actor_id) values (new.org_id, new.id, null, new.stage, (select auth.uid()));
  elsif new.stage is distinct from old.stage or (new.stage = 'lost' and new.lost_reason is distinct from old.lost_reason) then
    insert into public.lead_stage_history (org_id, lead_id, from_stage, to_stage, lost_reason, actor_id)
      values (new.org_id, new.id, old.stage, new.stage, new.lost_reason, (select auth.uid()));
  end if;
  return null;
end $$;

create trigger leads_record_stage after insert or update on public.leads
  for each row execute function private.record_lead_stage();

-- History is never edited. Deleting the whole organisation (the organisation row is already gone when the cascade arrives) is the only way it goes.
create or replace function private.guard_lead_history() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and not exists (select 1 from public.organizations o where o.id = old.org_id) then return old; end if;
  raise exception 'The lead stage history cannot be changed or deleted.' using errcode = 'P0001';
end $$;
create trigger lead_stage_history_guard before update or delete on public.lead_stage_history
  for each row execute function private.guard_lead_history();

-- Hard deletion would erase the lead and its history. The delete policy and grant stay so that a prohibited attempt gets this plain message (admins) or is
-- filtered by row level security (everyone else). Deleting the whole organisation is the one exception.
create or replace function private.guard_lead_delete() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if exists (select 1 from public.organizations o where o.id = old.org_id) then
    raise exception 'A lead cannot be deleted: its history is kept. Mark it lost instead.' using errcode = 'P0001';
  end if;
  return old;
end $$;
create trigger leads_no_delete before delete on public.leads
  for each row execute function private.guard_lead_delete();

create or replace function private.guard_retailer_delete() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if exists (select 1 from public.organizations o where o.id = old.org_id)
     and exists (select 1 from public.leads l where l.org_id = old.org_id and l.retailer_id = old.id) then
    raise exception 'A retailer that has a lead cannot be deleted: the lead history is kept. Mark the lead lost instead.' using errcode = 'P0001';
  end if;
  return old;
end $$;
create trigger retailers_no_delete before delete on public.retailers
  for each row execute function private.guard_retailer_delete();

-- ---------------------------------------------------------------------------
-- Atomic creation. SECURITY INVOKER: row level security and every trigger above apply to the caller, so this grants nothing the caller could not already do.
-- The organisation id comes from the server's session, and the caller must be able to write in it. The two inserts are one transaction: if the lead insert fails
-- (for example an invalid source), the retailer is rolled back too. p_source defaults to 'manual' ONLY when the argument is omitted; an explicit NULL is stored as NULL
-- (unknown attribution, e.g. a CSV row with no source), because 'manual' must mean the lead really was entered by hand. p_id makes a retry safe: the same id returns what already exists and writes nothing.
-- ---------------------------------------------------------------------------
create or replace function public.create_retailer_with_lead(
  p_org_id uuid, p_business text, p_location text, p_category text, p_contact text, p_email text, p_phone text, p_instagram text, p_website text,
  p_qualification text, p_source text default 'manual', p_id uuid default null
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare r public.retailers; l public.leads; rid uuid := coalesce(p_id, gen_random_uuid()); made boolean := false;
begin
  if p_org_id is null or not private.can_write(p_org_id) then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('retailer|' || rid::text, 0));

  select * into r from public.retailers where id = rid;
  if found then
    -- a retry of the same request returns what is there; an id that belongs to something different is refused
    if r.org_id <> p_org_id or r.business <> p_business then raise exception 'conflict' using errcode = '23505'; end if;
  else
    insert into public.retailers (id, org_id, business, location, category, contact, email, phone, instagram, website, qualification)
      values (rid, p_org_id, p_business, p_location, p_category, p_contact, p_email, p_phone, p_instagram, p_website, p_qualification)
      returning * into r;
    made := true;
  end if;

  select * into l from public.leads where org_id = r.org_id and retailer_id = r.id order by last_activity_at desc limit 1;
  if not found then
    insert into public.leads (org_id, retailer_id, stage, source) values (r.org_id, r.id, 'new', p_source) returning * into l;
    made := true;
  end if;
  return jsonb_build_object('created', made, 'retailer', to_jsonb(r), 'lead', to_jsonb(l));
end $$;

revoke all on function public.create_retailer_with_lead(uuid, text, text, text, text, text, text, text, text, text, text, uuid) from public, anon;
grant execute on function public.create_retailer_with_lead(uuid, text, text, text, text, text, text, text, text, text, text, uuid) to authenticated;

-- Internal helpers are not part of the API (trigger functions are checked for EXECUTE only when a trigger is created).
revoke all on function private.lead_transition_allowed(text, text), private.guard_lead(), private.record_lead_stage(), private.guard_lead_history(),
  private.guard_lead_delete(), private.guard_retailer_delete() from public, anon, authenticated;
