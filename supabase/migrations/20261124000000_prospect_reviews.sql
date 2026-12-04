-- Prospecting history: remember which discovery candidates a person has already reviewed (accepted, rejected, or "not now"), so a rejected shop is not
-- shown again by default and every decision stays on record.
-- LOCAL DEVELOPMENT ONLY. Not applied to any hosted project. Tested in PGlite (tests/prospect-reviews-db.test.ts).
--
-- What this adds (two new tables, one function, two triggers; nothing existing is altered):
--   * public.prospect_reviews         one row per (organisation, provider, place reference): the CURRENT decision.
--   * public.prospect_review_history  append-only: one row per decision ever made (a changed mind adds a row, it never rewrites one).
--   * public.record_prospect_review() the one function the application calls (SECURITY INVOKER: row level security applies as the signed-in user).
-- What it stores: only the candidate's reference (provider + id), the decision, a reason code, an optional short note by the person, who decided, when, and
-- (for an accepted candidate) the retailer it became. It stores NO name, address, phone, website, rating or any other provider content: provider data stays
-- transient (docs/GOOGLE_MAPS_B2B_LEAD_GENERATION.md). Only provider 'local_test' (invented shops) is allowed now; a later migration must widen this
-- together with the client's sign-off on storing Google place identifiers.
-- What it does NOT change: authentication, existing RLS policies, organisation isolation, any existing table, function, grant or trigger.
--
-- Security: row level security on both tables (read = member, write = can_write, no delete anywhere, history is written only by the trigger);
-- reviewed_by and reviewed_at are set by the database and cannot be spoofed; the place reference, provider and organisation of a row never change.
--
-- ROLLBACK (only the objects below; no existing data is touched):
--   drop function public.record_prospect_review(uuid, text, text, text, text, text, uuid);
--   drop table public.prospect_review_history;
--   drop table public.prospect_reviews;
--   drop function private.guard_prospect_review();
--   drop function private.log_prospect_review();

create table public.prospect_reviews (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.organizations (id) on delete cascade,
  provider     text not null check (provider in ('local_test')),
  place_ref    text not null check (char_length(place_ref) between 1 and 200),
  decision     text not null check (decision in ('accepted', 'rejected', 'deferred')),
  reason       text check (reason in ('not_a_fit', 'wrong_category', 'wrong_location', 'closed_or_gone', 'already_known', 'other')),
  note         text check (char_length(note) <= 300),
  retailer_id  uuid references public.retailers (id) on delete set null,
  reviewed_by  uuid references auth.users (id) on delete set null,
  reviewed_at  timestamptz not null default now(),
  review_count integer not null default 1 check (review_count >= 1),
  unique (org_id, provider, place_ref),
  -- a rejection always says why; nothing else carries a reason; only an accepted candidate can point at a retailer
  constraint prospect_reviews_reason_shape check ((decision = 'rejected') = (reason is not null)),
  constraint prospect_reviews_retailer_only_when_accepted check (decision = 'accepted' or retailer_id is null)
);

create table public.prospect_review_history (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organizations (id) on delete cascade,
  provider    text not null,
  place_ref   text not null,
  decision    text not null check (decision in ('accepted', 'rejected', 'deferred')),
  reason      text,
  note        text,
  retailer_id uuid references public.retailers (id) on delete set null,
  reviewed_by uuid references auth.users (id) on delete set null,
  reviewed_at timestamptz not null
);
create index prospect_review_history_lookup on public.prospect_review_history (org_id, provider, place_ref, reviewed_at);

-- ---------------------------------------------------------------------------
-- Guard: the database sets who and when, keeps the identity fixed, and refuses a retailer from another organisation
-- ---------------------------------------------------------------------------
create or replace function private.guard_prospect_review() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  -- A foreign-key action (a retailer or user account being deleted sets the column to null) runs at depth > 1. That is housekeeping, not a decision:
  -- it must not count as a review or move the timestamp.
  if tg_op = 'UPDATE' and pg_trigger_depth() > 1 then
    if new.id <> old.id or new.org_id <> old.org_id or new.provider <> old.provider or new.place_ref <> old.place_ref or new.decision <> old.decision then
      raise exception 'the candidate of a review cannot change' using errcode = 'P0001';
    end if;
    new.review_count := old.review_count; new.reviewed_at := old.reviewed_at;
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.review_count := 1;
  else
    if new.id <> old.id or new.org_id <> old.org_id or new.provider <> old.provider or new.place_ref <> old.place_ref then
      raise exception 'the candidate of a review cannot change' using errcode = 'P0001';
    end if;
    new.review_count := old.review_count + 1;
  end if;
  if auth.uid() is not null then new.reviewed_by := auth.uid(); end if; -- cannot be spoofed
  new.reviewed_at := now();
  if new.retailer_id is not null and not exists (select 1 from public.retailers r where r.id = new.retailer_id and r.org_id = new.org_id) then
    raise exception 'the retailer belongs to another organisation' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger prospect_reviews_guard before insert or update on public.prospect_reviews for each row execute function private.guard_prospect_review();

create or replace function private.log_prospect_review() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.review_count = old.review_count then return new; end if; -- housekeeping by a foreign-key action (the guard kept the count) is not a decision
  insert into public.prospect_review_history (org_id, provider, place_ref, decision, reason, note, retailer_id, reviewed_by, reviewed_at)
    values (new.org_id, new.provider, new.place_ref, new.decision, new.reason, new.note, new.retailer_id, new.reviewed_by, new.reviewed_at);
  return new;
end $$;
create trigger prospect_reviews_log after insert or update on public.prospect_reviews for each row execute function private.log_prospect_review();

-- ---------------------------------------------------------------------------
-- Row level security (same helpers and shape as the other tables)
-- ---------------------------------------------------------------------------
alter table public.prospect_reviews enable row level security;
alter table public.prospect_review_history enable row level security;
create policy prospect_reviews_select on public.prospect_reviews for select to authenticated using (private.is_member(org_id));
create policy prospect_reviews_insert on public.prospect_reviews for insert to authenticated with check (private.can_write(org_id));
create policy prospect_reviews_update on public.prospect_reviews for update to authenticated using (private.can_write(org_id)) with check (private.can_write(org_id));
create policy prospect_review_history_select on public.prospect_review_history for select to authenticated using (private.is_member(org_id));
revoke all on public.prospect_reviews, public.prospect_review_history from anon;
revoke delete, truncate on public.prospect_reviews from authenticated;
revoke insert, update, delete, truncate on public.prospect_review_history from authenticated;
revoke all on function private.guard_prospect_review(), private.log_prospect_review() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The one way the application records a decision (a new row, or a changed mind on the same candidate)
-- ---------------------------------------------------------------------------
create or replace function public.record_prospect_review(p_org_id uuid, p_provider text, p_place_ref text, p_decision text, p_reason text default null, p_note text default null, p_retailer_id uuid default null)
returns public.prospect_reviews
language plpgsql security invoker set search_path = ''
as $$
declare r public.prospect_reviews;
begin
  insert into public.prospect_reviews as pr (org_id, provider, place_ref, decision, reason, note, retailer_id)
    values (p_org_id, p_provider, p_place_ref, p_decision, p_reason, nullif(btrim(p_note), ''), p_retailer_id)
  on conflict (org_id, provider, place_ref) do update
    set decision = excluded.decision, reason = excluded.reason, note = excluded.note, retailer_id = excluded.retailer_id
  returning * into r;
  return r;
end $$;
revoke all on function public.record_prospect_review(uuid, text, text, text, text, text, uuid) from public, anon;
grant execute on function public.record_prospect_review(uuid, text, text, text, text, text, uuid) to authenticated;
