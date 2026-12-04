-- Cheri & Co. -- B2C Sales Agent: approved FAQs and the AI reply analysis (AI-assisted drafting).
--
-- STATUS: NOT APPLIED. Saved for review; the owner applies it in the Supabase SQL Editor. Needs the B2C enquiries migration (20261114...) first.
-- Until it is applied: the FAQ screen and API answer "not set up yet"; AI drafting still works from the product catalogue alone (it treats "no FAQs"
-- as "no approved FAQ"); the analysis of a draft (intent, escalation, missing information) is shown right after it is generated but is not stored.
--
-- Two new tables, nothing else changed (no existing policy, grant, column or trigger is touched):
--
--   enquiry_faqs          The owner's approved answers. Replaces the hard-coded empty FAQ list. An FAQ is born a DRAFT and the agent never uses a draft.
--                         Only an owner, admin or approver can make one APPROVED (or change an approved one); the approver and the time are stamped by the
--                         database, not the application. A writer may still draft, archive or demote one. Hard delete: owner/admin.
--   enquiry_ai_analyses   Append-only record of what the AI agent concluded for one generated reply: intent, whether a person must handle it and why,
--                         what information was missing, which approved products/FAQs it relied on, and which model and prompt wrote it. Rows can be read and
--                         added by the organisation's writers; there is NO update or delete policy, so the history cannot be rewritten.
--                         It holds no customer text and no contact details.
--
-- ROLLBACK (drops only what this migration added):
--   drop table public.enquiry_ai_analyses;
--   drop table public.enquiry_faqs;
--   drop function private.guard_enquiry_faq();

create table public.enquiry_faqs (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organizations (id) on delete cascade,
  topic       text not null check (char_length(topic) between 1 and 120),
  -- words a customer might use; the agent matches them against the enquiry. Lower-case, trimmed by the application.
  keywords    text[] not null default '{}' check (cardinality(keywords) <= 20),
  answer      text not null check (char_length(answer) between 1 and 1000),
  status      text not null default 'draft' check (status in ('draft', 'approved', 'archived')),
  approved_by uuid references auth.users (id) on delete set null,
  approved_at timestamptz,
  created_by  uuid default auth.uid() references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (org_id, id)
);
create index on public.enquiry_faqs (org_id, status);
create index on public.enquiry_faqs (created_by) where created_by is not null;
create index on public.enquiry_faqs (approved_by) where approved_by is not null;

create table public.enquiry_ai_analyses (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references public.organizations (id) on delete cascade,
  enquiry_id          uuid not null,
  message_id          uuid not null,
  intent              text not null check (char_length(intent) between 1 and 60),
  escalate            boolean not null,
  escalation_reason   text check (escalation_reason is null or char_length(escalation_reason) <= 300),
  missing_information jsonb not null default '[]'::jsonb check (jsonb_typeof(missing_information) = 'array'),
  owner_confirmation  jsonb not null default '[]'::jsonb check (jsonb_typeof(owner_confirmation) = 'array'),
  -- what the reply is grounded in: [{"kind":"product"|"faq","id":"<uuid>"}]
  grounding           jsonb not null default '[]'::jsonb check (jsonb_typeof(grounding) = 'array'),
  generator           text not null check (generator in ('ai', 'template')),
  model               text check (char_length(model) <= 64),
  prompt_version      text check (char_length(prompt_version) <= 40),
  created_by          uuid default auth.uid() references auth.users (id) on delete set null,
  created_at          timestamptz not null default now(),
  foreign key (org_id, enquiry_id) references public.enquiries (org_id, id) on delete cascade,
  foreign key (org_id, message_id) references public.enquiry_messages (org_id, id) on delete cascade
);
create index on public.enquiry_ai_analyses (org_id, message_id, created_at desc);
create index on public.enquiry_ai_analyses (org_id, enquiry_id, created_at desc);
create index on public.enquiry_ai_analyses (created_by) where created_by is not null;

alter table public.enquiry_faqs enable row level security;
alter table public.enquiry_ai_analyses enable row level security;

revoke all on public.enquiry_faqs, public.enquiry_ai_analyses from anon, authenticated;
grant select, insert, update, delete on public.enquiry_faqs to authenticated;
grant select, insert on public.enquiry_ai_analyses to authenticated;

create policy enquiry_faqs_read   on public.enquiry_faqs for select to authenticated using (private.is_member(org_id));
create policy enquiry_faqs_insert on public.enquiry_faqs for insert to authenticated with check (private.can_write(org_id));
create policy enquiry_faqs_update on public.enquiry_faqs for update to authenticated using (private.can_write(org_id)) with check (private.can_write(org_id));
create policy enquiry_faqs_delete on public.enquiry_faqs for delete to authenticated using (private.is_admin(org_id));

create policy enquiry_ai_analyses_read   on public.enquiry_ai_analyses for select to authenticated using (private.is_member(org_id));
create policy enquiry_ai_analyses_insert on public.enquiry_ai_analyses for insert to authenticated with check (private.can_write(org_id));

-- ---------------------------------------------------------------------------
-- Who may approve an FAQ. RLS lets every writer edit a row; this trigger adds the rule RLS cannot express.
-- ---------------------------------------------------------------------------
create or replace function private.guard_enquiry_faq() returns trigger
language plpgsql set search_path = ''
as $$
declare content_changed boolean;
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' then
    if new.org_id is distinct from old.org_id then
      raise exception 'An FAQ cannot move to another organisation.' using errcode = 'P0001';
    end if;
    content_changed := new.topic is distinct from old.topic or new.keywords is distinct from old.keywords or new.answer is distinct from old.answer;
  end if;

  if new.status = 'approved' then
    if tg_op = 'INSERT' or old.status is distinct from 'approved' or content_changed then
      if not private.can_decide(new.org_id) then
        raise exception 'Only an owner, admin or approver can approve an FAQ or change an approved one.' using errcode = 'P0001';
      end if;
      new.approved_by := auth.uid();
      new.approved_at := now();
    else
      new.approved_by := old.approved_by;
      new.approved_at := old.approved_at;
    end if;
  elsif new.status = 'draft' then
    new.approved_by := null;
    new.approved_at := null;
  elsif tg_op = 'UPDATE' then
    -- archived: keep who approved it and when, as history
    new.approved_by := old.approved_by;
    new.approved_at := old.approved_at;
  else
    new.approved_by := null;
    new.approved_at := null;
  end if;
  return new;
end $$;

create trigger enquiry_faqs_guard before insert or update on public.enquiry_faqs
  for each row execute function private.guard_enquiry_faq();

revoke all on function private.guard_enquiry_faq() from public, anon, authenticated;
