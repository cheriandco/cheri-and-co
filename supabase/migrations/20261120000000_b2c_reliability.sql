-- B2C Sales Agent: final reliability layer (freeze round).
--
-- NOT APPLIED to any hosted database. Apply only to a verified development project first, never straight to production.
--
-- What it adds on top of 20261114000000_b2c_enquiries.sql (nothing existing is dropped except the 6-argument create_b2c_enquiry, which is replaced by a
-- 7-argument version whose extra argument is optional, so every existing call keeps working):
--
--  1. create_b2c_enquiry(..., p_customer jsonb default null) now FINDS OR CREATES the customer inside the same transaction as the enquiry.
--     * Two simultaneous requests for the same new person serialise on transaction-scoped advisory locks (email, Instagram, phone) taken in a fixed order,
--       so exactly one customer row is created and both enquiries link to it. Application checks alone could not guarantee that (customers has no unique
--       constraint on contact details, and adding one would break existing data and the CRM's manual entry).
--     * A failed enquiry rolls the new customer back with it: no orphan customers.
--     * Matching order: email, then Instagram, then phone. A phone matches only when the digits are identical, or when one side is a 10-digit national number
--       and the other is the same ten digits behind a 1-3 digit country code. Two numbers that both carry a country code must be fully equal, so +1 and +91
--       numbers that share their last ten digits are never merged.
--     * More than one customer matching the same detail is AMBIGUOUS: nothing is linked or created, the enquiry is still saved, and the caller is told.
--     * A matched customer is only ever FILLED IN (blank email/phone/Instagram/city); an existing value is never overwritten.
--  2. One OPEN follow-up per enquiry is now enforced by a partial unique index (the application check stays as the friendly first line).
--  3. A B2C follow-up task cannot be re-pointed at another enquiry or another source.
--  4. Closing an enquiry and submitting its reply are serialised on the enquiry row (section 4 below), so an enquiry can never end up closed with a reply waiting.
--
-- Rollback: drop the new function and recreate the 6-argument one from 20261114000000; drop the index and the trigger below. No data changes.

drop function if exists public.create_b2c_enquiry(uuid, text, uuid, uuid, text, text);

create function public.create_b2c_enquiry(
  p_org_id uuid, p_source text, p_customer_id uuid, p_product_id uuid, p_subject text, p_message text, p_customer jsonb default null
) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  eid uuid;
  cid uuid := p_customer_id;
  made boolean := false;
  ambiguous boolean := false;
  v_email text := nullif(lower(btrim(coalesce(p_customer ->> 'email', ''))), '');
  v_ig    text := nullif(lower(regexp_replace(btrim(coalesce(p_customer ->> 'instagram', '')), '^@', '')), '');
  v_phone text := nullif(regexp_replace(coalesce(p_customer ->> 'phone', ''), '\D', '', 'g'), '');
  v_name  text := nullif(btrim(coalesce(p_customer ->> 'name', '')), '');
  v_city  text := nullif(btrim(coalesce(p_customer ->> 'city', '')), '');
  n int;
begin
  if p_customer_id is null and p_customer is not null then
    if v_name is null then raise exception 'A new customer needs a name.' using errcode = '22023'; end if;
    -- Fixed lock order (email, Instagram, phone, then the message below) so concurrent requests can never deadlock. The phone lock uses the last ten digits so a
    -- national and an international spelling of the same number queue behind each other.
    if v_email is not null then perform pg_advisory_xact_lock(hashtextextended('b2c-cust|' || p_org_id::text || '|e|' || v_email, 0)); end if;
    if v_ig    is not null then perform pg_advisory_xact_lock(hashtextextended('b2c-cust|' || p_org_id::text || '|i|' || v_ig, 0)); end if;
    if v_phone is not null then perform pg_advisory_xact_lock(hashtextextended('b2c-cust|' || p_org_id::text || '|p|' || right(v_phone, 10), 0)); end if;

    if v_email is not null then
      select count(*), (array_agg(c.id order by c.created_at, c.id))[1] into n, cid from public.customers c where c.org_id = p_org_id and lower(c.email) = v_email;
      if n > 1 then ambiguous := true; cid := null; end if;
    end if;
    if cid is null and not ambiguous and v_ig is not null then
      select count(*), (array_agg(c.id order by c.created_at, c.id))[1] into n, cid from public.customers c where c.org_id = p_org_id and lower(regexp_replace(c.instagram, '^@', '')) = v_ig;
      if n > 1 then ambiguous := true; cid := null; end if;
    end if;
    if cid is null and not ambiguous and v_phone is not null then
      select count(*), (array_agg(c.id order by c.created_at, c.id))[1] into n, cid from public.customers c
        where c.org_id = p_org_id and c.phone is not null and (
          regexp_replace(c.phone, '\D', '', 'g') = v_phone
          or (length(v_phone) = 10 and length(regexp_replace(c.phone, '\D', '', 'g')) between 11 and 13 and right(regexp_replace(c.phone, '\D', '', 'g'), 10) = v_phone)
          or (length(regexp_replace(c.phone, '\D', '', 'g')) = 10 and length(v_phone) between 11 and 13 and right(v_phone, 10) = regexp_replace(c.phone, '\D', '', 'g')));
      if n > 1 then ambiguous := true; cid := null; end if;
    end if;

    if cid is not null then
      -- Fill blanks only; never overwrite what the CRM already holds. (An email we did not match on cannot belong to another customer, because the email
      -- lookup above runs first and would have found it.)
      update public.customers c set
        email = coalesce(c.email, v_email),
        instagram = coalesce(c.instagram, v_ig),
        phone = coalesce(c.phone, case when v_phone is null then null else (p_customer ->> 'phone') end),
        city = coalesce(c.city, v_city)
        where c.org_id = p_org_id and c.id = cid
          and (c.email is null and v_email is not null or c.instagram is null and v_ig is not null or c.phone is null and v_phone is not null or c.city is null and v_city is not null);
    elsif not ambiguous then
      insert into public.customers (org_id, name, email, phone, instagram, city)
        values (p_org_id, v_name, v_email, case when v_phone is null then null else (p_customer ->> 'phone') end, v_ig, v_city) returning id into cid;
      made := true;
    end if;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_org_id::text || '|' || p_message, 0));

  select e.id into eid from public.enquiry_messages m
    join public.enquiries e on e.org_id = m.org_id and e.id = m.enquiry_id
    where m.org_id = p_org_id and m.direction = 'inbound' and m.body = p_message
      and m.created_at >= now() - interval '10 minutes'
      and e.source = p_source and e.customer_id is not distinct from cid
    limit 1;
  if found then
    return jsonb_build_object('id', eid, 'duplicate', true, 'customer_id', cid, 'customer_created', false, 'customer_ambiguous', ambiguous);
  end if;

  insert into public.enquiries (org_id, source, customer_id, product_id, subject)
    values (p_org_id, p_source, cid, p_product_id, p_subject) returning id into eid;
  insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by, product_id)
    values (p_org_id, eid, 'inbound', p_message, 'received', 'customer', p_product_id);
  return jsonb_build_object('id', eid, 'duplicate', false, 'customer_id', cid, 'customer_created', made, 'customer_ambiguous', ambiguous);
end $$;

revoke all on function public.create_b2c_enquiry(uuid, text, uuid, uuid, text, text, jsonb) from public, anon;
grant execute on function public.create_b2c_enquiry(uuid, text, uuid, uuid, text, text, jsonb) to authenticated;

-- One open follow-up per enquiry, whatever the application does. (Fails to build only if an organisation already has two open follow-ups on one enquiry;
-- resolve those by hand first.)
create unique index tasks_one_open_b2c_followup on public.tasks (org_id, related_ref) where source = 'B2C enquiry' and status = 'open';

create function private.guard_b2c_followup() returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if old.source = 'B2C enquiry' and (new.source is distinct from old.source or new.related_ref is distinct from old.related_ref or new.org_id <> old.org_id) then
    raise exception 'A B2C follow-up cannot be moved to another enquiry.' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger tasks_guard_b2c_followup before update on public.tasks for each row execute function private.guard_b2c_followup();
revoke all on function private.guard_b2c_followup() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. Close versus submit race (found by tests/b2c-enquiry-concurrency.test.ts against a real PostgreSQL).
--    Before: "close" checked for a waiting reply and "submit" created one at the same moment, so an enquiry could end up CLOSED with a reply waiting for
--    approval (neither transaction could see the other's uncommitted work). Now submit takes the enquiry row lock (the lock a close UPDATE already holds before its guard runs) after locking the message and before writing, so they run one after
--    the other, and a reply can only be submitted on an enquiry that is not closed (reopen it first, as the application already requires).
-- ---------------------------------------------------------------------------
create or replace function private.guard_enquiry() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare nested boolean := pg_trigger_depth() > 1;
begin
  if tg_op = 'INSERT' then
    if auth.uid() is not null then new.created_by := auth.uid(); end if;
    if new.status <> 'new' then raise exception 'an enquiry starts as new' using errcode = 'P0001'; end if;
    return new;
  end if;
  if new.id <> old.id or new.org_id <> old.org_id or new.created_at <> old.created_at
     or (new.created_by is distinct from old.created_by and not (new.created_by is null and nested)) then
    raise exception 'this field cannot be changed' using errcode = 'P0001';
  end if;
  if new.status <> old.status and not nested then
    -- a person may only close an enquiry that has no reply waiting for a decision, or reopen it to the status its replies imply
    if new.status = 'closed' then
      if exists (select 1 from public.enquiry_messages m where m.enquiry_id = old.id and m.status = 'pending_approval') then
        raise exception 'a reply is waiting for a decision' using errcode = 'P0001';
      end if;
    elsif old.status <> 'closed' or new.status <> private.enquiry_derived_status(old.id) then
      raise exception 'the status follows the replies and cannot be set directly' using errcode = 'P0001';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

create or replace function public.submit_b2c_reply(p_org_id uuid, p_enquiry_id uuid, p_message_id uuid, p_expected_body text, p_title text, p_subject text)
returns public.approvals
language plpgsql security invoker set search_path = ''
as $$
declare m public.enquiry_messages; a public.approvals;
begin
  select * into m from public.enquiry_messages where id = p_message_id and enquiry_id = p_enquiry_id and org_id = p_org_id and direction = 'outbound' for update;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  if m.status = 'pending_approval' and m.body = p_expected_body then
    select * into a from public.approvals where id = m.approval_id and org_id = m.org_id;
    return a;
  end if;
  if m.status <> 'draft' then raise exception 'invalid state' using errcode = 'P0001'; end if;
  if m.body <> p_expected_body then raise exception 'draft changed' using errcode = 'P0001'; end if;
  -- Lock order everywhere is message first, then enquiry (edits and decisions already work that way through the status trigger), so there is no deadlock.
  -- This takes the same enquiry row lock a close UPDATE holds while its guard runs: whichever comes second waits, then sees the other's committed result.
  perform 1 from public.enquiries e where e.id = p_enquiry_id and e.org_id = p_org_id and e.status <> 'closed' for update;
  if not found then raise exception 'invalid state' using errcode = 'P0001'; end if;
  insert into public.approvals (org_id, title, type, generated_by, status, preview, meta)
    values (m.org_id, left(p_title, 200), 'B2C Reply', 'b2c', 'pending', m.body,
            jsonb_strip_nulls(jsonb_build_object('kind', 'b2c_reply', 'subject', p_subject, 'isSample', false, 'allowedClaims', '[]'::jsonb, 'agent', 'b2c',
              'ref', m.enquiry_id, 'messageId', m.id, 'productId', m.product_id, 'aiAssisted', m.generated_by = 'ai', 'aiModel', m.model)))
    returning * into a;
  update public.enquiry_messages set status = 'pending_approval', approval_id = a.id where id = m.id;
  return a;
end $$;
