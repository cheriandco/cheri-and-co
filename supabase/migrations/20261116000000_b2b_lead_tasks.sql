-- Cheri & Co. -- B2B Lead Agent: lead-linked follow-up tasks (milestone B-3).
--
-- STATUS: NOT APPLIED. Saved for review; the owner applies it in the Supabase SQL Editor. It needs the B2B lead integrity migration (20261115...) first, because it
-- points at public.leads (org_id, id), the unique key that migration adds. Until it is applied the lead follow-up API answers 503 "not set up yet"; the general
-- task list, the task API and every other task keep working exactly as before (the task queries do not name the new columns).
--
-- This is NOT a new task system. It adds three optional columns to the existing public.tasks table:
--   lead_id      the B2B lead the task is about. NULL for every existing task and for every general or B2C task (nothing is rewritten or guessed).
--   trigger_key  why the system created the task ("stage:contacted", "stale"). NULL for tasks a person typed in. Only meaningful with a lead_id.
--   description  a short note on what to do and why (up to 1000 characters).
-- plus
--   * a composite foreign key (org_id, lead_id) -> leads (org_id, id): a task can only point at a lead of its own organisation (same pattern as every other tenant
--     link). Deleting an organisation still removes everything it owns.
--   * a partial UNIQUE index: at most one pending (open or postponed) task per lead and trigger. This is what prevents duplicate follow-ups, including when two
--     requests race. A done task frees the slot. Tasks with no trigger_key are never limited.
--   * a guard trigger: lead_id and trigger_key cannot be changed after the task is created.
--   * one index for "the tasks of this lead".
-- No existing policy, grant, column or row is changed: the tasks policies (read = member, write = owner/admin/approver/staff, delete = owner/admin) already cover the
-- new columns, and the single owner account needs nothing extra (assignee_id is left alone; there is no assignment in this milestone).
--
-- ROLLBACK (drops only what this migration added; the tasks themselves are kept):
--   drop trigger tasks_lead_guard on public.tasks;
--   drop function private.guard_task_lead();
--   drop index public.tasks_lead_trigger_pending_idx, public.tasks_lead_idx;
--   alter table public.tasks drop constraint tasks_lead_fk, drop constraint tasks_trigger_needs_lead, drop constraint tasks_trigger_key_check, drop constraint tasks_description_check;
--   alter table public.tasks drop column lead_id, drop column trigger_key, drop column description;

alter table public.tasks
  add column lead_id     uuid,
  add column trigger_key text,
  add column description text;

alter table public.tasks
  add constraint tasks_lead_fk foreign key (org_id, lead_id) references public.leads (org_id, id) on delete cascade,
  add constraint tasks_trigger_needs_lead check (trigger_key is null or lead_id is not null),
  add constraint tasks_trigger_key_check check (trigger_key is null or trigger_key ~ '^[a-z][a-z0-9_:]{0,58}$'),
  add constraint tasks_description_check check (description is null or char_length(description) between 1 and 1000);

create unique index tasks_lead_trigger_pending_idx on public.tasks (org_id, lead_id, trigger_key)
  where trigger_key is not null and status in ('open', 'postponed');
create index tasks_lead_idx on public.tasks (org_id, lead_id, created_at desc) where lead_id is not null;

create or replace function private.guard_task_lead() returns trigger
language plpgsql set search_path = ''
as $$
begin
  if new.lead_id is distinct from old.lead_id or new.trigger_key is distinct from old.trigger_key then
    raise exception 'The lead and the trigger of a task cannot be changed after it is created.' using errcode = 'P0001';
  end if;
  return new;
end $$;

create trigger tasks_lead_guard before update on public.tasks
  for each row execute function private.guard_task_lead();

revoke all on function private.guard_task_lead() from public, anon, authenticated;
