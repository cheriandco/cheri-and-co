-- Rollback of 20261121000000_customer_identity.sql. NOT part of supabase/migrations/ on purpose: it is never applied automatically.
-- Run it in one transaction on the same database the migration was applied to. No customer data was changed by the migration, so none is changed here.
-- Order matters: the expression indexes are dropped BEFORE private.norm_phone / norm_email are restored, because an index must never outlive a change in its function's output.
begin;

drop trigger if exists customers_guard_identity on public.customers;
drop index if exists public.customers_identity_email_idx;
drop index if exists public.customers_identity_instagram_idx;
drop index if exists public.customers_identity_phone_idx;
drop function if exists public.customer_duplicate_groups(uuid);
drop function if exists private.guard_customer_identity();

-- Restore the previous function bodies (verbatim from 20261120000000 and 20261119000000). They are replaced in place; the argument lists are unchanged.
create or replace function public.create_b2c_enquiry(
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

create or replace function public.complete_lead_handoff(p_org_id uuid, p_lead_id uuid, p_customer jsonb default null, p_order jsonb default null) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  l public.leads; r public.retailers; h public.lead_handoffs; c public.customers; o public.orders;
  v_cmode text := p_customer ->> 'mode'; v_omode text := p_order ->> 'mode';
  v_cid uuid; v_oid uuid; v_total numeric; v_items jsonb; v_reason text; v_outcome text; v_dups jsonb;
  v_name text; v_email text; v_phone text; v_ig text; v_city text; v_made_c boolean := false; v_made_o boolean := false;
begin
  if p_org_id is null or v_uid is null or not private.can_write(p_org_id) then raise exception 'not authorized' using errcode = '42501'; end if;
  if v_cmode is not null and v_cmode not in ('link', 'create') then raise exception 'The customer mode must be link or create.' using errcode = 'P0001'; end if;
  if v_omode is not null and v_omode not in ('none', 'link', 'create') then raise exception 'The order mode must be none, link or create.' using errcode = 'P0001'; end if;

  -- one handoff at a time per lead: concurrent calls queue here, so a double click or a retry cannot create two customers or two orders
  select * into l from public.leads where org_id = p_org_id and id = p_lead_id for update;
  if not found then raise exception 'That lead does not exist in this organisation.' using errcode = 'P0001'; end if;
  if l.stage <> 'won' then raise exception 'Only a won lead can be handed off.' using errcode = 'P0001'; end if;
  select * into r from public.retailers where org_id = p_org_id and id = l.retailer_id;
  select * into h from public.lead_handoffs where org_id = p_org_id and lead_id = p_lead_id and voided_at is null;

  -- a completed handoff is final. The same request again returns what is recorded and writes nothing; a different one is refused.
  if found and h.status = 'completed' then
    -- "same request" means the same mode and the same target. A create retry must carry the same customer name, and the same total when one is given; a request that merely shares the word "create"
    -- but describes a different customer or order is a different request, so it is refused instead of being answered as if it had been honoured.
    if (v_cmode is null or (v_cmode = 'link' and (p_customer ->> 'id')::uuid = h.customer_id)
        or (v_cmode = 'create' and h.customer_origin = 'created'
            and lower(btrim(coalesce(p_customer ->> 'name', ''))) = (select lower(btrim(x.name)) from public.customers x where x.org_id = p_org_id and x.id = h.customer_id)))
       and (v_omode is null or (v_omode = 'none' and h.order_origin = 'none') or (v_omode = 'link' and (p_order ->> 'id')::uuid = h.order_id)
        or (v_omode = 'create' and h.order_origin = 'created'
            and (nullif(btrim(coalesce(p_order ->> 'total', '')), '') is null
                 or (select x.total = (p_order ->> 'total')::numeric from public.orders x where x.org_id = p_org_id and x.id = h.order_id)))) then
      return jsonb_build_object('outcome', 'unchanged', 'handoff', to_jsonb(h),
        'customer', (select to_jsonb(x) from public.customers x where x.org_id = p_org_id and x.id = h.customer_id),
        'order', (select to_jsonb(x) from public.orders x where x.org_id = p_org_id and x.id = h.order_id));
    end if;
    raise exception 'This lead has already been handed off. A completed handoff cannot be changed.' using errcode = 'P0001';
  end if;
  v_outcome := case when h.id is null then 'created' else 'updated' end;
  v_cid := h.customer_id; v_oid := h.order_id;

  -- ---- customer ----
  if v_cid is null and v_cmode = 'link' then
    select * into c from public.customers where org_id = p_org_id and id = (p_customer ->> 'id')::uuid;
    if not found then raise exception 'That customer does not exist in this organisation.' using errcode = 'P0001'; end if;
    v_cid := c.id;
  elsif v_cid is null and v_cmode = 'create' then
    v_name := btrim(coalesce(p_customer ->> 'name', '')); v_email := nullif(btrim(coalesce(p_customer ->> 'email', '')), ''); v_phone := nullif(btrim(coalesce(p_customer ->> 'phone', '')), '');
    v_ig := nullif(btrim(coalesce(p_customer ->> 'instagram', '')), ''); v_city := nullif(btrim(coalesce(p_customer ->> 'city', '')), '');
    if char_length(v_name) not between 1 and 200 then raise exception 'A customer needs a name (1 to 200 characters).' using errcode = 'P0001'; end if;
    -- Two different leads can create the same customer at the same moment, and the lead-row lock above does not serialise them. This transaction-scoped lock does:
    -- it queues customer creation per organisation, so the duplicate check below always sees every customer already committed. Lock order is always lead row, then this, then the order row.
    perform pg_advisory_xact_lock(hashtextextended('handoff-customer|' || p_org_id::text, 0));
    -- never create a duplicate: a match on email, phone or Instagram (or, with none of those, the same name and city) stops here and names the matches
    select coalesce(jsonb_agg(x.id), '[]'::jsonb) into v_dups from public.customers x where x.org_id = p_org_id and (
        (private.norm_email(v_email) is not null and private.norm_email(x.email) = private.norm_email(v_email))
     or (private.norm_phone(v_phone) is not null and private.norm_phone(x.phone) = private.norm_phone(v_phone))
     or (private.norm_handle(v_ig) is not null and private.norm_handle(x.instagram) = private.norm_handle(v_ig))
     or (private.norm_email(v_email) is null and private.norm_phone(v_phone) is null and private.norm_handle(v_ig) is null
         and lower(btrim(x.name)) = lower(v_name) and lower(btrim(coalesce(x.city, ''))) = lower(coalesce(v_city, ''))));
    if jsonb_array_length(v_dups) > 0 then
      raise exception 'A matching customer already exists. Link it instead of creating a duplicate.' using errcode = 'P0001', detail = v_dups::text;
    end if;
    insert into public.customers (org_id, name, email, phone, instagram, city, interests)
      values (p_org_id, v_name, v_email, v_phone, v_ig, v_city,
              coalesce((select array_agg(btrim(t)) from jsonb_array_elements_text(case when jsonb_typeof(p_customer -> 'interests') = 'array' then p_customer -> 'interests' else '[]'::jsonb end) t where btrim(t) <> ''), '{}'))
      returning * into c;
    v_cid := c.id; v_made_c := true;
  elsif v_cid is not null and v_cmode = 'link' and (p_customer ->> 'id')::uuid is distinct from v_cid then
    raise exception 'A different customer is already linked to this lead.' using errcode = 'P0001';
  elsif v_cid is not null and v_cmode = 'create' then
    raise exception 'A customer is already linked to this lead.' using errcode = 'P0001';
  end if;

  -- ---- order (only once a customer is linked) ----
  v_reason := case when v_cid is null then 'customer_not_chosen' end;
  if v_cid is not null and h.order_origin is null then
    if v_omode = 'none' then
      null;
    elsif v_omode = 'link' then
      select * into o from public.orders where org_id = p_org_id and id = (p_order ->> 'id')::uuid for update;
      if not found then raise exception 'That order does not exist in this organisation.' using errcode = 'P0001'; end if;
      if o.status in ('cancelled', 'returned') then raise exception 'A cancelled or returned order cannot be linked.' using errcode = 'P0001'; end if;
      if o.retailer_id is not null and o.retailer_id <> l.retailer_id then raise exception 'That order belongs to a different retailer.' using errcode = 'P0001'; end if;
      if o.customer_id is not null and o.customer_id <> v_cid then raise exception 'That order belongs to a different customer.' using errcode = 'P0001'; end if;
      if exists (select 1 from public.lead_handoffs x where x.org_id = p_org_id and x.order_id = o.id and x.voided_at is null) then raise exception 'That order is already linked to another handoff.' using errcode = 'P0001'; end if;
      v_oid := o.id;
    elsif v_omode = 'create' then
      v_total := case when jsonb_typeof(p_order -> 'total') in ('number', 'string') then nullif(p_order ->> 'total', '')::numeric end;
      if v_total is null or v_total <= 0 then
        v_reason := 'order_details_missing';                 -- no total, no order: the lead stays won and the handoff stays pending
      else
        if v_total > 9999999999.99 then raise exception 'The order total is too large.' using errcode = 'P0001'; end if;
        v_items := case when jsonb_typeof(p_order -> 'lineItems') = 'array' then p_order -> 'lineItems' else '[]'::jsonb end;
        insert into public.orders (org_id, customer_id, retailer_id, channel, status, total, line_items, ordered_at)
          values (p_org_id, v_cid, l.retailer_id, 'b2b', 'new', round(v_total, 2), v_items, coalesce(nullif(p_order ->> 'orderedAt', '')::timestamptz, now()))
          returning * into o;
        v_oid := o.id; v_made_o := true;
      end if;
    else
      v_reason := 'order_not_decided';
    end if;
  elsif v_cid is not null and h.order_origin is not null then
    null;
  end if;

  declare
    v_origin_c text := coalesce(h.customer_origin, case when v_cid is null then null when v_made_c then 'created' else 'linked' end);
    v_origin_o text := coalesce(h.order_origin, case when v_made_o then 'created' when v_oid is not null then 'linked' when v_cid is not null and v_omode = 'none' then 'none' end);
    v_done boolean := v_cid is not null and v_origin_o is not null;
  begin
    if h.id is null then
      insert into public.lead_handoffs (org_id, lead_id, retailer_id, customer_id, customer_origin, order_id, order_origin, status, pending_reason, created_by, completed_at, completed_by)
        values (p_org_id, p_lead_id, l.retailer_id, v_cid, v_origin_c, v_oid, v_origin_o, case when v_done then 'completed' else 'pending' end,
                case when v_done then null else coalesce(v_reason, 'order_not_decided') end, v_uid, case when v_done then now() end, case when v_done then v_uid end)
        returning * into h;
    else
      update public.lead_handoffs set customer_id = v_cid, customer_origin = v_origin_c, order_id = v_oid, order_origin = v_origin_o,
          status = case when v_done then 'completed' else 'pending' end, pending_reason = case when v_done then null else coalesce(v_reason, 'order_not_decided') end,
          completed_at = case when v_done then now() end, completed_by = case when v_done then v_uid end
        where id = h.id returning * into h;
    end if;
  end;

  insert into public.agent_activity (org_id, agent, action, ref_type, ref_id, actor_id)
    values (p_org_id, 'crm', left(format('Won lead handoff for %s: %s%s%s', r.business, h.status,
            case when v_made_c then ', customer created' when v_cid is not null and h.customer_origin = 'linked' then ', customer linked' else '' end,
            case when v_made_o then ', order created' when v_oid is not null then ', order linked' when h.order_origin = 'none' then ', no order' else '' end), 500), 'lead', p_lead_id, v_uid);

  return jsonb_build_object('outcome', v_outcome, 'handoff', to_jsonb(h),
    'customer', (select to_jsonb(x) from public.customers x where x.org_id = p_org_id and x.id = h.customer_id),
    'order', (select to_jsonb(x) from public.orders x where x.org_id = p_org_id and x.id = h.order_id));
end $$;

-- Restore the previous normalisers (20261119000000).
create or replace function private.norm_email(p text) returns text language sql immutable set search_path = ''
as $$ select nullif(nullif(lower(btrim(coalesce(p, ''))), ''), 'not recorded') $$;
create or replace function private.norm_phone(p text) returns text language sql immutable set search_path = ''
as $$ select case when length(regexp_replace(coalesce(p, ''), '\D', '', 'g')) >= 7 and lower(btrim(coalesce(p, ''))) <> 'not recorded'
                  then right(regexp_replace(p, '\D', '', 'g'), 10) end $$;
create or replace function private.norm_handle(p text) returns text language sql immutable set search_path = ''
as $$ select nullif(nullif(lower(ltrim(btrim(coalesce(p, '')), '@')), ''), 'not recorded') $$;

drop function if exists private.find_customers(uuid, text, text, text, uuid);
drop function if exists private.lock_customer_identity(uuid, text, text, text);
drop function if exists private.phone_possible(text, text);
drop function if exists private.phone_tail(text);
drop function if exists private.phone_digits(text);
drop function if exists private.phone_explicit(text);

commit;
