-- Cheri & Co. -- B2B Lead Agent: sales activity and interaction history (milestone B-4).
--
-- STATUS: NOT APPLIED. Saved for review; the owner applies it in the Supabase SQL Editor, AFTER the B2B lead integrity migration (20261115...), because it points
-- at public.leads (org_id, id). Until it is applied the activity API answers 503 "not set up yet", stale-lead detection keeps working from leads.last_activity_at,
-- and nothing else changes.
--
-- One new table, public.lead_activities: what a PERSON did or heard on a lead, written by that person (a call, a WhatsApp or email interaction recorded by hand, a
-- meeting, a note, the outcome of a follow-up). Nothing here sends a message: it is a record. It is a different thing from public.lead_stage_history (B-1), which
-- records stage changes, and the two are never merged or overwritten.
--
--   * Tenant safety: composite foreign keys (org_id, lead_id) -> leads and (org_id, retailer_id) -> retailers, so a row cannot name another organisation's lead or
--     retailer; a trigger also makes retailer_id the lead's own retailer (a different one is refused).
--   * Creator: created_by is the signed-in member (auth.uid()), set by the database, never taken from the request. It may be set to NULL only if that user account is
--     later deleted (the one permitted change to a row); the record itself stays.
--   * Append-only: no UPDATE or DELETE privilege for API roles, and a trigger refuses any edit or delete even from a privileged connection (except the NULLing of a
--     deleted user above, and removal of a whole organisation). Mistakes are corrected by adding a new note, not by editing history.
--   * occurred_at is when it happened (default now). A person may record something that happened earlier (not more than 2 years back) but not in the future
--     (5 minutes of clock drift allowed). created_at is when it was recorded and is never client-set.
--   * last_activity_at: after an insert the lead's last_activity_at is raised to occurred_at when that is later (never lowered, so a back-dated entry cannot make a lead
--     look less active). Only that column is touched; the stage, score and owner are not.
--   * Row Level Security: read = member, insert = owner/admin/approver/staff (can_write), no update, no delete.
--
-- ROLLBACK (removes only what this migration added; leads and tasks are untouched, last_activity_at keeps its value):
--   drop table public.lead_activities;
--   drop function private.guard_lead_activity(), private.guard_lead_activity_change(), private.touch_lead_activity();

create table public.lead_activities (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organizations (id) on delete cascade,
  lead_id     uuid not null,
  retailer_id uuid not null,
  type        text not null check (type in ('call', 'whatsapp', 'email', 'meeting', 'note', 'follow_up_outcome')),
  description text not null check (char_length(btrim(description)) between 1 and 2000),
  occurred_at timestamptz not null default now(),
  created_by  uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  constraint lead_activities_lead_fk foreign key (org_id, lead_id) references public.leads (org_id, id) on delete cascade,
  constraint lead_activities_retailer_fk foreign key (org_id, retailer_id) references public.retailers (org_id, id) on delete cascade
);

create index lead_activities_lead_idx on public.lead_activities (org_id, lead_id, occurred_at desc, id);
create index lead_activities_retailer_idx on public.lead_activities (org_id, retailer_id, occurred_at desc, id);
create index lead_activities_org_idx on public.lead_activities (org_id, occurred_at desc);

alter table public.lead_activities enable row level security;
revoke all on public.lead_activities from anon, authenticated;
grant select, insert on public.lead_activities to authenticated;
create policy lead_activities_read on public.lead_activities for select to authenticated using (private.is_member(org_id));
create policy lead_activities_insert on public.lead_activities for insert to authenticated with check (private.can_write(org_id));

-- Before insert: the retailer is the lead's retailer, the creator is the caller, the time is sane.
create or replace function private.guard_lead_activity() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare lead_retailer uuid;
begin
  select l.retailer_id into lead_retailer from public.leads l where l.org_id = new.org_id and l.id = new.lead_id;
  if lead_retailer is null then
    raise exception 'That lead does not exist in this organisation.' using errcode = 'P0001';
  end if;
  if new.retailer_id is not null and new.retailer_id <> lead_retailer then
    raise exception 'The retailer does not belong to that lead.' using errcode = 'P0001';
  end if;
  new.retailer_id := lead_retailer;
  if (select auth.uid()) is not null then
    if new.created_by is not null and new.created_by <> (select auth.uid()) then
      raise exception 'An activity is recorded by the signed-in member.' using errcode = 'P0001';
    end if;
    new.created_by := (select auth.uid());
  end if;
  new.created_at := now();
  if new.occurred_at > now() + interval '5 minutes' then
    raise exception 'An activity cannot be dated in the future.' using errcode = 'P0001';
  end if;
  if new.occurred_at < now() - interval '2 years' then
    raise exception 'An activity cannot be dated more than 2 years back.' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger lead_activities_guard before insert on public.lead_activities
  for each row execute function private.guard_lead_activity();

-- History is never edited or deleted. Two exceptions: a deleted user account is cleared from created_by, and removing the whole organisation removes its rows.
create or replace function private.guard_lead_activity_change() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and not exists (select 1 from public.organizations o where o.id = old.org_id) then return old; end if;
  if tg_op = 'UPDATE' and old.created_by is not null and new.created_by is null
     and (new.id, new.org_id, new.lead_id, new.retailer_id, new.type, new.description, new.occurred_at, new.created_at)
         is not distinct from (old.id, old.org_id, old.lead_id, old.retailer_id, old.type, old.description, old.occurred_at, old.created_at) then
    return new;
  end if;
  raise exception 'The activity history cannot be changed or deleted. Add a new note instead.' using errcode = 'P0001';
end $$;
create trigger lead_activities_append_only before update or delete on public.lead_activities
  for each row execute function private.guard_lead_activity_change();

-- After insert: raise the lead's last_activity_at to when the activity happened (never lower it).
create or replace function private.touch_lead_activity() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  update public.leads set last_activity_at = new.occurred_at
   where org_id = new.org_id and id = new.lead_id and last_activity_at < new.occurred_at;
  return null;
end $$;
create trigger lead_activities_touch after insert on public.lead_activities
  for each row execute function private.touch_lead_activity();

revoke all on function private.guard_lead_activity(), private.guard_lead_activity_change(), private.touch_lead_activity() from public, anon, authenticated;
