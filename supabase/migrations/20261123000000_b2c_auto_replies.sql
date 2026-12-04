-- B2C automatic replies: store a routine Instagram reply that the policy answered automatically, WITHOUT an approval record.
-- LOCAL DEVELOPMENT ONLY. Not applied to any hosted project. Tested in PGlite (tests/b2c-auto-replies-db.test.ts).
--
-- What this changes (nothing else):
--   * enquiry_messages gets three nullable columns: auto_basis ('faq' | 'catalogue'), delivery ('simulated' | 'delivered'), auto_policy_version.
--   * enquiry_messages.status accepts one new value, 'auto_replied' (an outbound message handled automatically; it never has an approval).
--   * Three CHECK constraints keep those columns and the status consistent.
--   * private.guard_enquiry_message() and private.enquiry_derived_status() are replaced (same signatures, same rules, plus the new state).
--   * One new function, public.record_auto_reply(), is the ONLY way to create an auto_replied message.
-- What it does NOT change: authentication, RLS policies, grants on tables, organisation isolation, the approval flow, human replies, the enquiry status
-- vocabulary (an enquiry whose first reply was automatic is 'replied', exactly like one a person replied to, so no existing screen or count changes).
--
-- Safety properties (see also SERVER-ONLY below):
--   * No approval is created or required for an auto_replied message (a check forbids one).
--   * A client cannot insert or edit an auto_replied row directly: the guard allows it only inside record_auto_reply() (a transaction-local flag it sets
--     and clears itself). Once written the row is frozen like any sent reply.
--   * Only Instagram enquiries, only open ones, only the first reply of an enquiry, and only delivery = 'simulated' (live delivery is not connected;
--     a later migration must widen this together with a validated Meta integration).
--   * Escalation is unchanged and stays in the application's policy: nothing here decides what is routine.
--
-- Depends on: 20261114 (enquiries, guard and derived-status functions, which it replaces; 20261120 only references them).
-- SERVER-ONLY: record_auto_reply() is executable by service_role ONLY (not by authenticated, anon or public). The routine-reply policy lives in the application, so
-- a signed-in writer must not be able to call this function and store an "automatic" reply of their own choosing. The application calls it from the server
-- with the service-role client after the policy has decided and after checking the user's permission, passing the organisation from the verified session;
-- the function itself still refuses another organisation's enquiry, non-Instagram, closed or already-answered enquiries and any delivery but 'simulated'.
-- Row level security does not apply to service_role, so those checks inside the function are the last word. Authenticated users cannot insert an
-- auto_replied row any other way either (the guard trigger needs the flag this function sets).
--
-- Rollback (run in this order; only valid while no auto_replied rows exist, otherwise delete or keep them knowingly):
--   drop function public.record_auto_reply(uuid, uuid, text, text, text, text, uuid);
--   alter table public.enquiry_messages drop constraint enquiry_messages_auto_shape, drop constraint enquiry_messages_auto_no_approval, drop constraint enquiry_messages_auto_columns_only_when_auto;
--   alter table public.enquiry_messages drop constraint enquiry_messages_status_check;
--   alter table public.enquiry_messages add constraint enquiry_messages_status_check check (status in ('received', 'draft', 'pending_approval', 'approved', 'rejected', 'sent_manually'));
--   alter table public.enquiry_messages drop column auto_basis, drop column delivery, drop column auto_policy_version;
--   then re-run the guard_enquiry_message() and enquiry_derived_status() definitions from 20261114000000_b2c_enquiries.sql.

alter table public.enquiry_messages
  add column auto_basis          text check (auto_basis in ('faq', 'catalogue')),
  add column delivery            text check (delivery in ('simulated', 'delivered')),
  add column auto_policy_version text check (char_length(auto_policy_version) between 1 and 60);

alter table public.enquiry_messages drop constraint enquiry_messages_status_check;
alter table public.enquiry_messages add constraint enquiry_messages_status_check
  check (status in ('received', 'draft', 'pending_approval', 'approved', 'rejected', 'sent_manually', 'auto_replied'));

-- an automatic reply carries all three facts, any other message carries none, and an automatic reply never has an approval
alter table public.enquiry_messages add constraint enquiry_messages_auto_shape
  check ((status = 'auto_replied') = (auto_basis is not null and delivery is not null and auto_policy_version is not null));
alter table public.enquiry_messages add constraint enquiry_messages_auto_columns_only_when_auto
  check (status = 'auto_replied' or (auto_basis is null and delivery is null and auto_policy_version is null));
alter table public.enquiry_messages add constraint enquiry_messages_auto_no_approval
  check (status <> 'auto_replied' or approval_id is null);

-- ---------------------------------------------------------------------------
-- The enquiry status stays in the existing vocabulary: an automatic reply makes the enquiry 'replied'
-- ---------------------------------------------------------------------------
create or replace function private.enquiry_derived_status(p_enquiry uuid) returns text
language sql stable security definer set search_path = ''
as $$
  select case coalesce((select m.status from public.enquiry_messages m where m.enquiry_id = p_enquiry and m.direction = 'outbound'
                         order by m.created_at desc, m.id desc limit 1), '')
    when '' then 'new'
    when 'sent_manually' then 'replied'
    when 'auto_replied' then 'replied'
    when 'approved' then 'approved'
    when 'pending_approval' then 'awaiting_approval'
    else 'draft_ready'
  end
$$;

-- ---------------------------------------------------------------------------
-- Guard: the 20261114 rules unchanged, plus the one gated way an auto_replied message can appear
-- ---------------------------------------------------------------------------
create or replace function private.guard_enquiry_message() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  a public.approvals;
  nested boolean := pg_trigger_depth() > 1; -- true when fired by a foreign-key action or by another trigger (never by a client statement)
  content_changed boolean;
begin
  if tg_op = 'INSERT' then
    if auth.uid() is not null then new.created_by := auth.uid(); end if; -- cannot be spoofed
    if new.direction = 'outbound' and (new.status <> 'draft' or new.approval_id is not null) then
      -- the only other thing an outbound message may start as: an automatic reply written by record_auto_reply() (its flag is set for that one statement, and only a caller with no signed-in user, i.e. the server's service role, is honoured: auth.uid() must be null)
      if not (new.status = 'auto_replied' and new.approval_id is null and auth.uid() is null and coalesce(current_setting('cheri.auto_reply', true), '') = 'on') then
        raise exception 'a reply must start as a draft' using errcode = 'P0001';
      end if;
    end if;
    return new;
  end if;

  -- UPDATE: identity columns never change (created_by may only be cleared when the user account is deleted)
  if new.id <> old.id or new.org_id <> old.org_id or new.enquiry_id <> old.enquiry_id or new.direction <> old.direction or new.created_at <> old.created_at
     or (new.created_by is distinct from old.created_by and not (new.created_by is null and nested))
     or new.auto_basis is distinct from old.auto_basis or new.delivery is distinct from old.delivery or new.auto_policy_version is distinct from old.auto_policy_version then
    raise exception 'this field cannot be changed' using errcode = 'P0001';
  end if;
  content_changed := new.body is distinct from old.body or new.generated_by <> old.generated_by or new.model is distinct from old.model
    or (new.product_id is distinct from old.product_id and not (new.product_id is null and nested));

  if old.direction = 'inbound' then
    if content_changed or new.status <> old.status or new.approval_id is distinct from old.approval_id then
      raise exception 'a customer message cannot be changed' using errcode = 'P0001';
    end if;
    return new;
  end if;

  if new.status = old.status then
    if old.status = 'draft' then
      if new.approval_id is not null then raise exception 'a draft has no approval' using errcode = 'P0001'; end if;
    elsif old.status = 'pending_approval' then
      if new.approval_id is distinct from old.approval_id or new.generated_by <> old.generated_by or new.model is distinct from old.model
         or (new.product_id is distinct from old.product_id and not (new.product_id is null and nested)) then
        raise exception 'a reply waiting for a decision cannot be changed' using errcode = 'P0001';
      end if;
      if new.body is distinct from old.body then
        -- only the copy of the approver's own edit (made by the approvals trigger) may change the text
        select * into a from public.approvals where id = new.approval_id and org_id = new.org_id and type = 'B2C Reply';
        if not found or a.status <> 'pending' or new.body <> a.preview then
          raise exception 'a reply waiting for a decision cannot be edited' using errcode = 'P0001';
        end if;
      end if;
    else
      -- rejected, approved, sent_manually, auto_replied: frozen
      if content_changed or new.approval_id is distinct from old.approval_id then
        raise exception 'a % reply cannot be changed', old.status using errcode = 'P0001';
      end if;
    end if;
    return new;
  end if;

  -- status transitions: the only ones that exist (none leads to or from auto_replied)
  if old.status = 'rejected' and new.status = 'draft' then
    if new.approval_id is not null then raise exception 'a draft has no approval' using errcode = 'P0001'; end if;
    return new; -- the person may have rewritten it; the link to the old approval is cleared
  end if;

  if not ((old.status = 'draft' and new.status = 'pending_approval') or (old.status = 'pending_approval' and new.status in ('approved', 'rejected'))
          or (old.status = 'approved' and new.status = 'sent_manually')) then
    raise exception 'a reply cannot move from % to %', old.status, new.status using errcode = 'P0001';
  end if;
  if new.approval_id is null or (old.status <> 'draft' and new.approval_id is distinct from old.approval_id)
     or new.generated_by <> old.generated_by or new.model is distinct from old.model or (new.product_id is distinct from old.product_id and not (new.product_id is null and nested)) then
    raise exception 'the approval link and the content cannot change with the status' using errcode = 'P0001';
  end if;
  select * into a from public.approvals where id = new.approval_id and org_id = new.org_id and type = 'B2C Reply' and meta ->> 'kind' = 'b2c_reply';
  if not found then raise exception 'no valid reply approval' using errcode = 'P0001'; end if;
  if new.body <> a.preview then raise exception 'the text differs from the approval' using errcode = 'P0001'; end if;
  if new.status = 'pending_approval' and a.status <> 'pending' then raise exception 'the approval is not pending' using errcode = 'P0001'; end if;
  if new.status in ('approved', 'sent_manually') and a.status not in ('approved', 'executed') then raise exception 'the approval is not approved' using errcode = 'P0001'; end if;
  if new.status = 'rejected' and a.status <> 'rejected' then raise exception 'the approval is not rejected' using errcode = 'P0001'; end if;
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- The one way to record an automatic reply (SECURITY INVOKER, executable by service_role only: see SERVER-ONLY above)
-- ---------------------------------------------------------------------------
create or replace function public.record_auto_reply(p_org_id uuid, p_enquiry_id uuid, p_body text, p_basis text, p_delivery text, p_policy_version text, p_product_id uuid default null)
returns public.enquiry_messages
language plpgsql security invoker set search_path = ''
as $$
declare e public.enquiries; m public.enquiry_messages;
begin
  if p_delivery is distinct from 'simulated' then
    raise exception 'live delivery is not connected: only simulated automatic replies can be recorded' using errcode = 'P0001';
  end if;
  select * into e from public.enquiries where id = p_enquiry_id and org_id = p_org_id for update;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  if e.source <> 'instagram' then raise exception 'automatic replies are only recorded for Instagram enquiries' using errcode = 'P0001'; end if;
  if e.status = 'closed' then raise exception 'the enquiry is closed' using errcode = 'P0001'; end if;
  -- only the first reply of an enquiry may be automatic: anything a person has started (a draft, a reply waiting for a decision) or sent is theirs
  if exists (select 1 from public.enquiry_messages x where x.enquiry_id = e.id and x.org_id = e.org_id and x.direction = 'outbound') then
    raise exception 'this enquiry already has a reply' using errcode = 'P0001';
  end if;
  perform set_config('cheri.auto_reply', 'on', true);
  insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by, product_id, auto_basis, delivery, auto_policy_version)
    values (p_org_id, p_enquiry_id, 'outbound', p_body, 'auto_replied', 'template', p_product_id, p_basis, p_delivery, p_policy_version)
    returning * into m;
  perform set_config('cheri.auto_reply', '', true);
  return m;
end $$;

revoke all on function public.record_auto_reply(uuid, uuid, text, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.record_auto_reply(uuid, uuid, text, text, text, text, uuid) to service_role;
revoke all on function private.enquiry_derived_status(uuid), private.guard_enquiry_message() from public, anon, authenticated;
