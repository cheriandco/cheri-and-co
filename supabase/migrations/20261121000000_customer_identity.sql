-- Customer identity and duplicate prevention (cross-agent audit C-1, C-2, C-3).
--
-- NOT APPLIED to any hosted database. Apply only to a verified development project first, never straight to production. Back the project up first.
-- Rollback: supabase/rollbacks/20261121000000_customer_identity.down.sql (outside migrations/ on purpose). See docs/CUSTOMER_IDENTITY_MIGRATION_PROPOSAL.md.
--
-- Depends on: 20261101 (customers), 20261119 (private.norm_* and complete_lead_handoff), 20261120 (create_b2c_enquiry).
--
-- What it does:
--  1. One matching rule, in the database. email, Instagram and phone are compared on normalised values only (private.norm_email / norm_handle / norm_phone).
--     Phone is country-aware: two numbers with an explicit country code (+ or 00) match only when every digit is equal; two numbers without one match on their
--     last 10 digits (both need at least 10 digits; shorter numbers need every digit equal); one with and one without is NEVER a match, only a "possible"
--     match (private.phone_possible) for a person to review. Invalid, junk, repeated-digit and implausible-length numbers have no key.
--  2. One lock helper (private.lock_customer_identity) and one finder (private.find_customers).
--  3. A BEFORE INSERT OR UPDATE trigger on customers (private.guard_customer_identity) that takes the locks and refuses a second customer who shares a strong
--     key with another customer of the same organisation (SQLSTATE 23505, constraint customers_identity). It protects every writer: B2C intake, the B2B
--     handoff, CRM create and edit, the CSV import and a direct API write. On UPDATE only keys the edit adds or changes are checked, so existing duplicates
--     never block this migration and a customer who already shares a detail can still have other fields edited.
--  4. Non-unique expression indexes for the lookups. (Unique indexes are not used: matching is on any one of three keys and "ambiguous" is a legitimate state.)
--  5. create_b2c_enquiry and complete_lead_handoff use the shared rule and locks. B2C now stores the trimmed value the person typed (no lower-casing, no @ stripped)
--     for NEW customers; no existing row is rewritten. The handoff function is the 20261119 text with one added line.
--  6. public.customer_duplicate_groups(org): a read-only report of customers who already share a key, and of possible phone matches. Nothing is merged or changed.
--
-- Not changed: any existing customer row; name/city checks (the handoff and the CSV preview keep theirs; the database never conflicts on a name).
-- Note: norm_phone changes meaning (it now returns a comparison key, not bare digits). Only equality and "is not null" are used by its callers, so the handoff keeps
-- working; the expression indexes below are created AFTER the change, and the rollback drops them BEFORE restoring the old function.

-- ---------------------------------------------------------------------------
-- 1. Normalisers (immutable, so they can be indexed)
-- ---------------------------------------------------------------------------
create or replace function private.norm_email(p text) returns text language sql immutable set search_path = ''
as $$ select case when x ~ '^[^@[:space:]]+@[^@[:space:]]+$' then x end from (select nullif(nullif(lower(btrim(coalesce(p, ''))), ''), 'not recorded') as x) s $$;

create or replace function private.phone_explicit(p text) returns boolean language sql immutable set search_path = ''
as $$ select coalesce(p, '') ~ '^[\s().-]*(\+|00)' $$;

-- The digits of a valid phone number (a leading 00 removed), or null for invalid, junk or implausible values.
create or replace function private.phone_digits(p text) returns text language sql immutable set search_path = ''
as $$
  select case when d is null or length(d) not between 7 and 15 then null
              when (select count(distinct ch) from regexp_split_to_table(d, '') as ch) <= 2 then null   -- 0000000000, 1212121212
              when strpos('01234567890123456789', d) > 0 then null                                       -- 1234567890
              else d end
  from (select case when lower(btrim(coalesce(p, ''))) = 'not recorded' then null
                    else nullif(case when coalesce(p, '') ~ '^[\s().-]*00' and coalesce(p, '') !~ '^[\s().-]*\+' then substr(regexp_replace(coalesce(p, ''), '\D', '', 'g'), 3)
                                     else regexp_replace(coalesce(p, ''), '\D', '', 'g') end, '') end as d) s
$$;

create or replace function private.phone_tail(p text) returns text language sql immutable set search_path = ''
as $$ select case when length(d) >= 10 then right(d, 10) end from (select private.phone_digits(p) as d) s $$;

-- The comparison key. Equal keys are a match: 'x' + every digit for an explicit country code, otherwise 'n' + the last 10 digits (or every digit under 10).
create or replace function private.norm_phone(p text) returns text language sql immutable set search_path = ''
as $$
  select case when d is null then null
              when private.phone_explicit(p) then 'x' || d
              else 'n' || (case when length(d) >= 10 then right(d, 10) else d end) end
  from (select private.phone_digits(p) as d) s
$$;

-- One side has an explicit country code, the other does not, and their last ten digits agree: not a match, but worth a person's look.
create or replace function private.phone_possible(a text, b text) returns boolean language sql immutable set search_path = ''
as $$ select coalesce(private.phone_digits(a) is not null and private.phone_digits(b) is not null
                      and private.phone_explicit(a) <> private.phone_explicit(b)
                      and private.phone_tail(a) is not null and private.phone_tail(a) = private.phone_tail(b), false) $$;

-- ---------------------------------------------------------------------------
-- 2. Lock helper and finder
-- ---------------------------------------------------------------------------
-- Transaction-scoped advisory locks, one per usable key, always in the order email, Instagram, phone. A transaction that only takes locks in that order cannot
-- deadlock with another that does the same. The handoff also holds its per-organisation lock, always taken first.
create or replace function private.lock_customer_identity(p_org uuid, p_email text, p_phone text, p_handle text) returns void
language plpgsql set search_path = '' as $$
declare e text := private.norm_email(p_email); i text := private.norm_handle(p_handle); ph text := private.norm_phone(p_phone);
begin
  if e  is not null then perform pg_advisory_xact_lock(hashtextextended('cust|' || p_org::text || '|e|' || e, 0)); end if;
  if i  is not null then perform pg_advisory_xact_lock(hashtextextended('cust|' || p_org::text || '|i|' || i, 0)); end if;
  if ph is not null then perform pg_advisory_xact_lock(hashtextextended('cust|' || p_org::text || '|p|' || ph, 0)); end if;
end $$;

-- Customers of the organisation who share a strong key with the given details (one row per shared detail). Names are never compared.
create or replace function private.find_customers(p_org uuid, p_email text, p_phone text, p_handle text, p_exclude uuid default null)
returns table (id uuid, field text) language sql stable set search_path = '' as $$
  select c.id, 'email'::text from public.customers c
    where c.org_id = p_org and c.id is distinct from p_exclude and private.norm_email(p_email) is not null and private.norm_email(c.email) = private.norm_email(p_email)
  union all
  select c.id, 'instagram'::text from public.customers c
    where c.org_id = p_org and c.id is distinct from p_exclude and private.norm_handle(p_handle) is not null and private.norm_handle(c.instagram) = private.norm_handle(p_handle)
  union all
  select c.id, 'phone'::text from public.customers c
    where c.org_id = p_org and c.id is distinct from p_exclude and private.norm_phone(p_phone) is not null and private.norm_phone(c.phone) = private.norm_phone(p_phone)
$$;

-- ---------------------------------------------------------------------------
-- 3. The trigger: the common enforcement point
-- ---------------------------------------------------------------------------
create or replace function private.guard_customer_identity() returns trigger language plpgsql security invoker set search_path = '' as $$
declare v_email text := new.email; v_phone text := new.phone; v_ig text := new.instagram; clash record;
begin
  if tg_op = 'UPDATE' then   -- only keys this edit adds or changes are checked
    if private.norm_email(new.email)    is not distinct from private.norm_email(old.email)    then v_email := null; end if;
    if private.norm_handle(new.instagram) is not distinct from private.norm_handle(old.instagram) then v_ig := null; end if;
    if private.norm_phone(new.phone)    is not distinct from private.norm_phone(old.phone)    then v_phone := null; end if;
  end if;
  if private.norm_email(v_email) is null and private.norm_handle(v_ig) is null and private.norm_phone(v_phone) is null then return new; end if;
  perform private.lock_customer_identity(new.org_id, v_email, v_phone, v_ig);   -- re-entrant: B2C and the handoff already hold these
  select f.id, f.field into clash from private.find_customers(new.org_id, v_email, v_phone, v_ig, new.id) f order by f.field, f.id limit 1;
  if found then
    raise exception 'Another customer in this organisation already has this %.', case clash.field when 'email' then 'email address' when 'instagram' then 'Instagram handle' else 'phone number' end
      using errcode = '23505', constraint = 'customers_identity', detail = 'customers_identity field=' || clash.field || ' id=' || clash.id::text;
  end if;
  return new;
end $$;

drop trigger if exists customers_guard_identity on public.customers;
create trigger customers_guard_identity before insert or update on public.customers
  for each row execute function private.guard_customer_identity();

-- ---------------------------------------------------------------------------
-- 4. Lookup indexes (not unique)
-- ---------------------------------------------------------------------------
create index if not exists customers_identity_email_idx on public.customers (org_id, private.norm_email(email));
create index if not exists customers_identity_instagram_idx on public.customers (org_id, private.norm_handle(instagram));
create index if not exists customers_identity_phone_idx on public.customers (org_id, private.norm_phone(phone));

-- ---------------------------------------------------------------------------
-- 5a. B2C intake: same signature and result as before, plus customer_possible_matches
-- ---------------------------------------------------------------------------
create or replace function public.create_b2c_enquiry(
  p_org_id uuid, p_source text, p_customer_id uuid, p_product_id uuid, p_subject text, p_message text, p_customer jsonb default null
) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  eid uuid;
  cid uuid := p_customer_id;
  made boolean := false;
  ambiguous boolean := false;
  possible jsonb := '[]'::jsonb;
  -- what the person typed, trimmed. Matching uses the normalised form (private.norm_*); storage keeps this.
  v_email text := nullif(btrim(coalesce(p_customer ->> 'email', '')), '');
  v_ig    text := nullif(btrim(coalesce(p_customer ->> 'instagram', '')), '');
  v_phone text := nullif(btrim(coalesce(p_customer ->> 'phone', '')), '');
  v_name  text := nullif(btrim(coalesce(p_customer ->> 'name', '')), '');
  v_city  text := nullif(btrim(coalesce(p_customer ->> 'city', '')), '');
  n int;
begin
  if p_customer_id is null and p_customer is not null then
    if v_name is null then raise exception 'A new customer needs a name.' using errcode = '22023'; end if;
    -- The same locks the customers trigger takes, in the same order, so a concurrent CRM create, handoff or import for the same person queues behind this one.
    perform private.lock_customer_identity(p_org_id, v_email, v_phone, v_ig);

    if private.norm_email(v_email) is not null then
      select count(*), (array_agg(c.id order by c.created_at, c.id))[1] into n, cid from public.customers c
        where c.org_id = p_org_id and private.norm_email(c.email) = private.norm_email(v_email);
      if n > 1 then ambiguous := true; cid := null; end if;
    end if;
    if cid is null and not ambiguous and private.norm_handle(v_ig) is not null then
      select count(*), (array_agg(c.id order by c.created_at, c.id))[1] into n, cid from public.customers c
        where c.org_id = p_org_id and private.norm_handle(c.instagram) = private.norm_handle(v_ig);
      if n > 1 then ambiguous := true; cid := null; end if;
    end if;
    if cid is null and not ambiguous and private.norm_phone(v_phone) is not null then
      select count(*), (array_agg(c.id order by c.created_at, c.id))[1] into n, cid from public.customers c
        where c.org_id = p_org_id and private.norm_phone(c.phone) = private.norm_phone(v_phone);
      if n > 1 then ambiguous := true; cid := null; end if;
    end if;

    if cid is not null then
      -- Fill blanks only; never overwrite what the CRM already holds, and never copy a detail that belongs to ANOTHER customer (the trigger would refuse it).
      update public.customers c set
        email = coalesce(c.email, case when private.norm_email(v_email) is null
                                         or not exists (select 1 from public.customers o where o.org_id = p_org_id and o.id <> c.id and private.norm_email(o.email) = private.norm_email(v_email))
                                       then v_email end),
        instagram = coalesce(c.instagram, case when private.norm_handle(v_ig) is null
                                         or not exists (select 1 from public.customers o where o.org_id = p_org_id and o.id <> c.id and private.norm_handle(o.instagram) = private.norm_handle(v_ig))
                                       then v_ig end),
        phone = coalesce(c.phone, case when private.norm_phone(v_phone) is null
                                         or not exists (select 1 from public.customers o where o.org_id = p_org_id and o.id <> c.id and private.norm_phone(o.phone) = private.norm_phone(v_phone))
                                       then v_phone end),
        city = coalesce(c.city, v_city)
        where c.org_id = p_org_id and c.id = cid
          and (c.email is null and v_email is not null or c.instagram is null and v_ig is not null or c.phone is null and v_phone is not null or c.city is null and v_city is not null);
    elsif not ambiguous then
      -- Not an automatic match, but a number that agrees on its last ten digits while only one side has a country code deserves a person's look.
      if v_phone is not null then
        select coalesce(jsonb_agg(c.id order by c.created_at, c.id), '[]'::jsonb) into possible from public.customers c
          where c.org_id = p_org_id and private.phone_possible(c.phone, v_phone);
      end if;
      insert into public.customers (org_id, name, email, phone, instagram, city)
        values (p_org_id, v_name, v_email, v_phone, v_ig, v_city) returning id into cid;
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
    return jsonb_build_object('id', eid, 'duplicate', true, 'customer_id', cid, 'customer_created', false, 'customer_ambiguous', ambiguous, 'customer_possible_matches', possible);
  end if;

  insert into public.enquiries (org_id, source, customer_id, product_id, subject)
    values (p_org_id, p_source, cid, p_product_id, p_subject) returning id into eid;
  insert into public.enquiry_messages (org_id, enquiry_id, direction, body, status, generated_by, product_id)
    values (p_org_id, eid, 'inbound', p_message, 'received', 'customer', p_product_id);
  return jsonb_build_object('id', eid, 'duplicate', false, 'customer_id', cid, 'customer_created', made, 'customer_ambiguous', ambiguous, 'customer_possible_matches', possible);
end $$;

-- ---------------------------------------------------------------------------
-- 5b. B2B handoff: the 20261119 function, verbatim except for one added line (marked "customer identity")
-- ---------------------------------------------------------------------------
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
    perform private.lock_customer_identity(p_org_id, v_email, v_phone, v_ig);   -- customer identity: the same locks the customers trigger takes, so a concurrent B2C intake, CRM create or import for this person queues here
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

-- ---------------------------------------------------------------------------
-- 6. Read-only report of existing duplicates. Changes nothing.
-- ---------------------------------------------------------------------------
create or replace function public.customer_duplicate_groups(p_org_id uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  with k as (
    select c.id, c.created_at, 'email'::text as field, private.norm_email(c.email) as key from public.customers c where c.org_id = p_org_id
    union all select c.id, c.created_at, 'instagram'::text, private.norm_handle(c.instagram) from public.customers c where c.org_id = p_org_id
    union all select c.id, c.created_at, 'phone'::text, private.norm_phone(c.phone) from public.customers c where c.org_id = p_org_id
  ), g as (
    select field, key, array_agg(id order by created_at, id) as ids from k where key is not null group by field, key having count(*) > 1
  ), p as (
    select a.id as a_id, b.id as b_id from public.customers a
      join public.customers b on b.org_id = a.org_id and a.id < b.id and private.phone_tail(a.phone) = private.phone_tail(b.phone)
      where a.org_id = p_org_id and private.phone_possible(a.phone, b.phone)
  )
  select jsonb_build_object(
    'groups', coalesce((select jsonb_agg(jsonb_build_object('field', field, 'key', key, 'customer_ids', to_jsonb(ids)) order by field, key) from g), '[]'::jsonb),
    'possible', coalesce((select jsonb_agg(jsonb_build_object('customer_ids', jsonb_build_array(a_id, b_id)) order by a_id, b_id) from p), '[]'::jsonb))
$$;

-- ---------------------------------------------------------------------------
-- Permissions: signed-in members only; the helpers are not callable by anon.
-- ---------------------------------------------------------------------------
revoke all on function private.norm_email(text), private.phone_explicit(text), private.phone_digits(text), private.phone_tail(text), private.norm_phone(text),
  private.phone_possible(text, text), private.lock_customer_identity(uuid, text, text, text), private.find_customers(uuid, text, text, text, uuid),
  private.guard_customer_identity(), public.customer_duplicate_groups(uuid) from public, anon;
grant execute on function private.norm_email(text), private.phone_explicit(text), private.phone_digits(text), private.phone_tail(text), private.norm_phone(text),
  private.phone_possible(text, text), private.lock_customer_identity(uuid, text, text, text), private.find_customers(uuid, text, text, text, uuid),
  public.customer_duplicate_groups(uuid) to authenticated;
