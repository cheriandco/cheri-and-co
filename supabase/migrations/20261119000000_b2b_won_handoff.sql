-- Cheri & Co. -- B2B Lead Agent: won lead -> customer / order handoff (milestone B-7).
--
-- STATUS: NOT APPLIED. Saved for review; the owner applies it in the Supabase SQL Editor AFTER the B-1 migration (20261115, it needs leads.source / lead_stage_history
-- and the composite key leads (org_id, id)). The B-6 report migration (20261118) is independent of this one. Until it is applied the handoff panel says "not set up yet".
--
-- What it adds (and why each piece is needed):
--   * public.lead_handoffs  -- ONE active row per lead recording the outcome of the handoff: which existing customer and which existing order it was linked to, whether it is
--                              pending or completed, and who/when. There is nowhere on customers, orders, retailers or leads to store that, and a retailer can have
--                              several leads, so the link has to be its own record. It does NOT copy customer or order data: it holds only ids.
--   * unique (org_id, id) on orders -- so the handoff can point at an order with a composite foreign key and it is impossible to link another organisation's order.
--                              (customers, retailers and leads already have it.) The customer and order links have no ON DELETE action, so a linked customer or order cannot be deleted while the handoff exists.
--                               Adding a unique constraint over a column that is already unique changes nothing else.
--   * public.complete_lead_handoff(...)  -- the one atomic, role-checked, idempotent step. It links or creates the customer and links or creates the order in ONE transaction,
--                              so a failure part-way leaves nothing behind. SECURITY DEFINER, with explicit membership/role checks, because the table is not writable
--                              directly (nobody can forge a completed handoff by inserting a row).
--   * public.lead_handoff_candidates(...) -- read only: the retailer's details, existing customers that match it by email, phone or Instagram handle, and the existing
--                              orders that could be linked. Nothing is guessed; the person chooses.
--   * public.b2b_handoff_summary(...) -- read only: won leads with a completed, pending or no handoff, for the Orchestrator brief and the report page.
--   * public.correct_lead_handoff(...)  -- the ONLY way to retire a wrong handoff: explicit (a written reason), authorised (owner/admin) and auditable (activity-log row).
--                              It never deletes or edits anything: the handoff row is kept and marked corrected, the customer and order stay in the CRM untouched, and
--                              the lead can then be handed off again.
--   The handoff NEVER changes a lead's stage, and the normal B-1 stage rules stay fully in force: a handed-off lead may still be moved (for example Won ->
--   Negotiation or Lost) by the usual rules. Won status and handoff status are separate facts, and reports show them separately.
--
-- Rules the database enforces
--   - Only a WON lead can be handed off. There is one ACTIVE handoff per lead (partial unique index), so a second one is impossible until the first is corrected; a repeat call returns what is recorded.
--   - Every link (lead, retailer, customer, order) is a composite foreign key with org_id: another organisation's record cannot be linked.
--   - A customer is created only if no existing customer matches its email, phone (last 10 digits) or Instagram handle; with none of those, only if no customer has the
--     same name and city. If one matches the call fails with the matching ids and creates nothing, so the person links instead of duplicating.
--   - A new order is always channel 'b2b', status 'new', for the linked customer and the lead's retailer, and needs an explicitly supplied total above 0. No amount, product,
--     quantity, payment or delivery state is ever invented. Without those details the handoff stays PENDING and the lead stays Won.
--   - An existing order can be linked only if it is not cancelled or returned, belongs to this organisation, is not already linked to another handoff, and its customer and
--     retailer (when set) are the ones being handed off. The order is not edited.
--   - The handoff is monotonic: pending can become completed, a missing customer/order can be filled in, but a recorded customer, order, retailer or creator never changes.
--   - Each call writes one agent_activity row (the existing activity log), in the same transaction.
--
-- ROLLBACK (nothing else depends on it):
--   drop function public.complete_lead_handoff(uuid, uuid, jsonb, jsonb), public.correct_lead_handoff(uuid, uuid, text), public.lead_handoff_candidates(uuid, uuid),
--     public.b2b_handoff_summary(uuid), private.guard_handoff(), private.norm_email(text), private.norm_phone(text), private.norm_handle(text);
--   drop table public.lead_handoffs;
--   alter table public.orders drop constraint orders_org_id_id_key;

alter table public.orders add constraint orders_org_id_id_key unique (org_id, id);

create table public.lead_handoffs (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references public.organizations (id) on delete cascade,
  lead_id         uuid not null,
  retailer_id     uuid not null,
  customer_id     uuid,
  customer_origin text check (customer_origin is null or customer_origin in ('linked', 'created')),
  order_id        uuid,
  order_origin    text check (order_origin is null or order_origin in ('none', 'linked', 'created')),
  status          text not null check (status in ('pending', 'completed')),
  pending_reason  text check (pending_reason is null or pending_reason in ('customer_not_chosen', 'order_not_decided', 'order_details_missing')),
  created_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now(),
  completed_at    timestamptz,
  completed_by    uuid references auth.users (id) on delete set null,
  voided_at       timestamptz,                                    -- set only by correct_lead_handoff(): the record is kept, never deleted
  voided_by       uuid references auth.users (id) on delete set null,
  void_reason     text check (void_reason is null or char_length(void_reason) between 1 and 500),
  constraint lead_handoffs_void_shape check ((voided_at is null) = (void_reason is null)),
  constraint lead_handoffs_lead_fk foreign key (org_id, lead_id) references public.leads (org_id, id) on delete cascade,
  constraint lead_handoffs_retailer_fk foreign key (org_id, retailer_id) references public.retailers (org_id, id) on delete cascade,
  constraint lead_handoffs_customer_fk foreign key (org_id, customer_id) references public.customers (org_id, id),
  constraint lead_handoffs_order_fk foreign key (org_id, order_id) references public.orders (org_id, id),
  constraint lead_handoffs_customer_shape check ((customer_id is null) = (customer_origin is null)),
  constraint lead_handoffs_order_shape check ((order_id is null) = (order_origin is null or order_origin = 'none')),
  constraint lead_handoffs_complete_shape check (
    (status = 'completed' and customer_id is not null and order_origin is not null and pending_reason is null and completed_at is not null)
    or (status = 'pending' and pending_reason is not null and completed_at is null))
);
-- one ACTIVE handoff per lead, and an order belongs to at most one active handoff; a corrected (voided) record stays as history and frees both
create unique index lead_handoffs_lead_key on public.lead_handoffs (org_id, lead_id) where voided_at is null;
create unique index lead_handoffs_order_key on public.lead_handoffs (org_id, order_id) where order_id is not null and voided_at is null;
create index lead_handoffs_lead_history_idx on public.lead_handoffs (org_id, lead_id, created_at);
create index lead_handoffs_customer_idx on public.lead_handoffs (org_id, customer_id) where customer_id is not null;
create index lead_handoffs_status_idx on public.lead_handoffs (org_id, status);

alter table public.lead_handoffs enable row level security;
revoke all on public.lead_handoffs from anon, authenticated;
grant select on public.lead_handoffs to authenticated;          -- no insert, update or delete: only complete_lead_handoff() writes
create policy lead_handoffs_read on public.lead_handoffs for select to authenticated using (private.is_member(org_id));

-- Defence in depth: whatever role writes (even the table owner), a recorded link never changes and the row is never deleted while the organisation exists.
create or replace function private.guard_handoff() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.organizations o where o.id = old.org_id) then
      raise exception 'A handoff record cannot be deleted.' using errcode = 'P0001';
    end if;
    return old;
  end if;
  if new.org_id is distinct from old.org_id or new.lead_id is distinct from old.lead_id or new.retailer_id is distinct from old.retailer_id
     or new.created_at is distinct from old.created_at or new.created_by is distinct from old.created_by then
    raise exception 'The lead, retailer and creator of a handoff cannot be changed.' using errcode = 'P0001';
  end if;
  if old.voided_at is not null then
    raise exception 'A corrected handoff record cannot be changed.' using errcode = 'P0001';
  end if;
  if new.voided_at is not null then
    -- the single permitted change to a finished record: marking it corrected, with every other column exactly as it was
    if (to_jsonb(new) - 'voided_at' - 'voided_by' - 'void_reason') is distinct from (to_jsonb(old) - 'voided_at' - 'voided_by' - 'void_reason') then
      raise exception 'A handoff can only be marked corrected; nothing else about it can change.' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if (old.customer_id is not null and new.customer_id is distinct from old.customer_id) or (old.customer_origin is not null and new.customer_origin is distinct from old.customer_origin)
     or (old.order_id is not null and new.order_id is distinct from old.order_id) or (old.order_origin is not null and new.order_origin is distinct from old.order_origin) then
    raise exception 'A recorded customer or order link cannot be changed.' using errcode = 'P0001';
  end if;
  if old.status = 'completed' and new is distinct from old then
    raise exception 'A completed handoff cannot be changed.' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger lead_handoffs_guard before update or delete on public.lead_handoffs for each row execute function private.guard_handoff();

-- ---------------------------------------------------------------------------
-- Matching keys: the same rules the CSV import uses for duplicate customers (email, phone last 10 digits, Instagram handle).
-- ---------------------------------------------------------------------------
create or replace function private.norm_email(p text) returns text language sql immutable set search_path = ''
as $$ select nullif(nullif(lower(btrim(coalesce(p, ''))), ''), 'not recorded') $$;
create or replace function private.norm_phone(p text) returns text language sql immutable set search_path = ''
as $$ select case when length(regexp_replace(coalesce(p, ''), '\D', '', 'g')) >= 7 and lower(btrim(coalesce(p, ''))) <> 'not recorded'
                  then right(regexp_replace(p, '\D', '', 'g'), 10) end $$;
create or replace function private.norm_handle(p text) returns text language sql immutable set search_path = ''
as $$ select nullif(nullif(lower(ltrim(btrim(coalesce(p, '')), '@')), ''), 'not recorded') $$;

-- ---------------------------------------------------------------------------
-- Read only: what a person needs to decide the handoff. Members of the organisation only; RLS applies (SECURITY INVOKER).
-- ---------------------------------------------------------------------------
create or replace function public.lead_handoff_candidates(p_org_id uuid, p_lead_id uuid) returns jsonb
language plpgsql stable security invoker set search_path = ''
as $$
declare l public.leads; r public.retailers; v_customers jsonb; v_orders jsonb; v_handoff jsonb; v_corrections jsonb;
begin
  if p_org_id is null or not private.is_member(p_org_id) then raise exception 'You are not a member of this organisation.' using errcode = '42501'; end if;
  select * into l from public.leads where org_id = p_org_id and id = p_lead_id;
  if not found then return null; end if;
  select * into r from public.retailers where org_id = p_org_id and id = l.retailer_id;

  select to_jsonb(h) into v_handoff from public.lead_handoffs h where h.org_id = p_org_id and h.lead_id = p_lead_id and h.voided_at is null;

  select coalesce(jsonb_agg(jsonb_build_object('id', c0.id, 'customer_id', c0.customer_id, 'order_id', c0.order_id, 'created_at', c0.created_at, 'voided_at', c0.voided_at,
           'void_reason', c0.void_reason, 'voided_by', c0.voided_by) order by c0.voided_at desc), '[]'::jsonb) into v_corrections
    from public.lead_handoffs c0 where c0.org_id = p_org_id and c0.lead_id = p_lead_id and c0.voided_at is not null;

  select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'name', m.name, 'email', m.email, 'phone', m.phone, 'instagram', m.instagram, 'city', m.city, 'reasons', m.reasons) order by m.name, m.id), '[]'::jsonb)
    into v_customers
  from (
    select c.id, c.name, c.email, c.phone, c.instagram, c.city,
      array_remove(array[
        case when private.norm_email(c.email) is not null and private.norm_email(c.email) = private.norm_email(r.email) then 'email' end,
        case when private.norm_phone(c.phone) is not null and private.norm_phone(c.phone) = private.norm_phone(r.phone) then 'phone' end,
        case when private.norm_handle(c.instagram) is not null and private.norm_handle(c.instagram) = private.norm_handle(r.instagram) then 'instagram' end,
        case when exists (select 1 from public.orders o where o.org_id = p_org_id and o.customer_id = c.id and o.retailer_id = r.id) then 'order_for_this_retailer' end,
        case when exists (select 1 from public.lead_handoffs h2 join public.leads l2 on l2.org_id = h2.org_id and l2.id = h2.lead_id
                          where h2.org_id = p_org_id and h2.customer_id = c.id and h2.voided_at is null and l2.retailer_id = r.id) then 'earlier_handoff_for_this_retailer' end
      ], null) as reasons
    from public.customers c where c.org_id = p_org_id
  ) m
  where cardinality(m.reasons) > 0
  limit 10;

  select coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'status', o.status, 'total', o.total, 'channel', o.channel, 'ordered_at', o.ordered_at, 'customer_id', o.customer_id,
           'line_items', jsonb_array_length(o.line_items)) order by o.ordered_at desc, o.id), '[]'::jsonb)
    into v_orders
  from (select * from public.orders o0 where o0.org_id = p_org_id and o0.retailer_id = r.id and o0.status not in ('cancelled', 'returned')
          and not exists (select 1 from public.lead_handoffs h3 where h3.org_id = p_org_id and h3.order_id = o0.id and h3.voided_at is null) order by o0.ordered_at desc limit 20) o;

  return jsonb_build_object(
    'lead', jsonb_build_object('id', l.id, 'stage', l.stage, 'retailer_id', l.retailer_id),
    'retailer', jsonb_build_object('id', r.id, 'business', r.business, 'contact', r.contact, 'email', r.email, 'phone', r.phone, 'instagram', r.instagram, 'location', r.location),
    'handoff', v_handoff, 'corrections', v_corrections, 'customers', v_customers, 'orders', v_orders);
end $$;

-- ---------------------------------------------------------------------------
-- The handoff itself. p_customer: null | {"mode":"link","id":uuid} | {"mode":"create","name","email","phone","instagram","city","interests"}
--                    p_order:    null | {"mode":"none"} | {"mode":"link","id":uuid} | {"mode":"create","total":number,"lineItems":[...],"orderedAt":iso}
-- null (or a create without a total) leaves that part undecided and the handoff PENDING; the call itself succeeds. Everything is one transaction.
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
-- Correction: the only way to retire a wrong handoff. Owner or admin only, a written reason is required, nothing is deleted or edited: the handoff record is kept and
-- marked corrected (who, when, why), the linked customer and order stay exactly as they are in the CRM (a person fixes those with the normal tools), the lead's stage is
-- not touched, and the lead can then be handed off again. Takes the same lead lock as the handoff, so a correction and a handoff cannot interleave.
-- ---------------------------------------------------------------------------
create or replace function public.correct_lead_handoff(p_org_id uuid, p_lead_id uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid()); v_reason text := btrim(coalesce(p_reason, '')); l public.leads; h public.lead_handoffs; r public.retailers;
begin
  if p_org_id is null or v_uid is null or not private.is_admin(p_org_id) then raise exception 'not authorized' using errcode = '42501'; end if;
  if char_length(v_reason) not between 1 and 500 then raise exception 'A correction needs a written reason (1 to 500 characters).' using errcode = 'P0001'; end if;
  select * into l from public.leads where org_id = p_org_id and id = p_lead_id for update;
  if not found then raise exception 'That lead does not exist in this organisation.' using errcode = 'P0001'; end if;
  select * into h from public.lead_handoffs where org_id = p_org_id and lead_id = p_lead_id and voided_at is null;
  if not found then raise exception 'This lead has no active handoff to correct.' using errcode = 'P0001'; end if;
  update public.lead_handoffs set voided_at = now(), voided_by = v_uid, void_reason = v_reason where id = h.id returning * into h;
  select * into r from public.retailers where org_id = p_org_id and id = l.retailer_id;
  insert into public.agent_activity (org_id, agent, action, ref_type, ref_id, actor_id)
    values (p_org_id, 'crm', left(format('Won lead handoff for %s corrected: %s', r.business, v_reason), 500), 'lead', p_lead_id, v_uid);
  return jsonb_build_object('handoff', to_jsonb(h));
end $$;

-- ---------------------------------------------------------------------------
-- Read only: Won leads and where their handoff stands, for the Orchestrator brief and the report page.
-- ---------------------------------------------------------------------------
create or replace function public.b2b_handoff_summary(p_org_id uuid) returns jsonb
language plpgsql stable security invoker set search_path = ''
as $$
declare v jsonb;
begin
  if p_org_id is null or not private.is_member(p_org_id) then raise exception 'You are not a member of this organisation.' using errcode = '42501'; end if;
  with w as (
    select l.id, l.retailer_id, h.status as hstatus,
      (select max(sh.created_at) from public.lead_stage_history sh where sh.org_id = p_org_id and sh.lead_id = l.id and sh.to_stage = 'won') as won_at
    from public.leads l left join public.lead_handoffs h on h.org_id = l.org_id and h.lead_id = l.id and h.voided_at is null
    where l.org_id = p_org_id and l.stage = 'won')
  select jsonb_build_object(
    'won_leads', (select count(*) from w),
    'completed', (select count(*) from w where hstatus = 'completed'),
    'pending', (select count(*) from w where hstatus = 'pending'),
    'awaiting', (select count(*) from w where hstatus is null),
    -- handoff status and Won status are separate facts: a handed-off lead may since have been moved, and a correction frees a lead for a new handoff
    'handed_off_not_won', (select count(*) from public.lead_handoffs hh join public.leads ll on ll.org_id = hh.org_id and ll.id = hh.lead_id
                           where hh.org_id = p_org_id and hh.voided_at is null and ll.stage <> 'won'),
    'corrected', (select count(*) from public.lead_handoffs hc where hc.org_id = p_org_id and hc.voided_at is not null),
    'awaiting_leads', coalesce((select jsonb_agg(jsonb_build_object('lead_id', a.id, 'retailer_id', a.retailer_id, 'business', r.business, 'won_at', a.won_at) order by a.won_at nulls last, a.id)
                                from (select * from w where hstatus is null order by won_at nulls last, id limit 20) a join public.retailers r on r.org_id = p_org_id and r.id = a.retailer_id), '[]'::jsonb))
    into v;
  return v;
end $$;

revoke all on function public.complete_lead_handoff(uuid, uuid, jsonb, jsonb), public.correct_lead_handoff(uuid, uuid, text), public.lead_handoff_candidates(uuid, uuid), public.b2b_handoff_summary(uuid) from public, anon;
grant execute on function public.complete_lead_handoff(uuid, uuid, jsonb, jsonb), public.correct_lead_handoff(uuid, uuid, text), public.lead_handoff_candidates(uuid, uuid), public.b2b_handoff_summary(uuid) to authenticated;
revoke all on function private.guard_handoff(), private.norm_email(text), private.norm_phone(text), private.norm_handle(text) from public, anon;
grant execute on function private.norm_email(text), private.norm_phone(text), private.norm_handle(text) to authenticated;
