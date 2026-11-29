-- Sellbase 0010_stripe_reservation_lifecycle
-- Apply before deploying the API/webhooks/jobs bundle. Existing Stripe sessions start
-- unconfirmed: the migration never releases stock merely because a clock has elapsed.
-- RLS and column privileges remain those of checkout_sessions (no new tables).
-- Rollback: stop checkout/jobs first and reconcile live provider sessions. Restore the
-- previous release_checkout_session/hold_booking (0004), release_expired_checkouts
-- (0001) and invoke_jobs (0003) definitions before dropping the three new columns and
-- deleting schema_version 0010. Rolling back reintroduces the overselling bug; prefer
-- rolling forward. See docs/guides/checkout-reservations.md for upgrade/recovery steps.

alter table sellbase.checkout_sessions
  add column provider_status text not null default 'unknown'
    check (provider_status in ('unknown', 'open', 'complete', 'expired', 'failed', 'not_required')),
  add column provider_checked_at timestamptz,
  add column provider_last_error text;

comment on column sellbase.checkout_sessions.provider_status is
  'Verified provider lifecycle; unknown includes ambiguous creation. complete keeps holds until the payment webhook. not_required is only for sandbox charges without a hosted session.';

-- Lock the session before its reservations, like place_order_from_checkout. Repeated
-- expiry events, SQL cron and a payment webhook cannot release/consume the same hold.
create or replace function sellbase.release_checkout_session(p_session_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session sellbase.checkout_sessions;
  r record;
begin
  select * into v_session from sellbase.checkout_sessions where id = p_session_id for update;
  if not found or v_session.status <> 'open' then return; end if;
  if v_session.provider = 'stripe'
     and v_session.provider_status not in ('expired', 'failed', 'not_required') then
    return; -- neither local TTL nor an API error proves the provider is unpayable
  end if;

  update sellbase.checkout_sessions set status = 'expired' where id = p_session_id;
  update sellbase.bookings set status = 'expired'
   where checkout_session_id = p_session_id and status = 'held';
  for r in
    select id, inventory_level_id, quantity from sellbase.inventory_reservations
     where checkout_session_id = p_session_id and released_at is null and consumed_at is null
     order by variant_id
     for update
  loop
    update sellbase.inventory_levels set reserved = greatest(reserved - r.quantity, 0)
     where id = r.inventory_level_id;
    update sellbase.inventory_reservations set released_at = now() where id = r.id;
  end loop;
end;
$$;

-- The direct pg_cron job has no provider credentials. It may release other providers
-- as before, but Stripe needs proof recorded by jobs or a verified terminal webhook.
create or replace function sellbase.release_expired_checkouts()
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  s record;
  n int := 0;
begin
  for s in select id from sellbase.checkout_sessions
            where status = 'open' and expires_at < now()
              and (provider <> 'stripe' or provider_status in ('expired', 'failed', 'not_required'))
            for update skip locked loop
    perform sellbase.release_checkout_session(s.id);
    n := n + 1;
  end loop;
  return n;
end;
$$;

create or replace function sellbase.hold_booking(p_store_id uuid, p_session_id uuid, p_line jsonb, p_expires timestamptz)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_booking jsonb := p_line -> 'booking';
  v_resource uuid := (v_booking ->> 'resource_id')::uuid;
  v_capacity int;
  v_id uuid;
begin
  select coalesce(capacity, 1) into v_capacity from sellbase.service_specs
   where variant_id = (p_line ->> 'variant_id')::uuid;
  v_capacity := coalesce(v_capacity, 1);

  -- A clock alone cannot release a slot while its Stripe Checkout may still be paid.
  update sellbase.bookings set status = 'expired'
   where resource_id = v_resource and status = 'held' and expires_at < now()
     and not exists (
       select 1 from sellbase.checkout_sessions cs
        where cs.id = bookings.checkout_session_id and cs.provider = 'stripe' and cs.status = 'open'
          and cs.provider_status not in ('expired', 'failed', 'not_required')
     );

  for s in 1..v_capacity loop
    begin
      insert into sellbase.bookings
        (store_id, product_id, variant_id, resource_id, seat, status, starts_at, ends_at, occupied,
         expires_at, checkout_session_id)
      values
        (p_store_id, (p_line ->> 'product_id')::uuid, (p_line ->> 'variant_id')::uuid, v_resource, s, 'held',
         (v_booking ->> 'starts_at')::timestamptz, (v_booking ->> 'ends_at')::timestamptz,
         tstzrange((v_booking ->> 'occupied_start')::timestamptz, (v_booking ->> 'occupied_end')::timestamptz),
         p_expires, p_session_id)
      returning id into v_id;
      return v_id;
    exception when exclusion_violation then
      -- seat taken; try the next one
    end;
  end loop;

  perform sellbase.raise_error('SLOT_UNAVAILABLE',
    format('The %s slot is no longer available.', v_booking ->> 'starts_at'),
    'Pick another time from GET /storefront/availability and update the cart item.',
    jsonb_build_object('resource_id', v_resource, 'starts_at', v_booking ->> 'starts_at'));
  return null;
end;
$$;

create or replace function sellbase.invoke_jobs()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_key text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'sellbase_jobs_url';
  select decrypted_secret into v_key from vault.decrypted_secrets where name = 'sellbase_jobs_key';
  if v_url is null or v_key is null then
    return; -- not configured yet: `sellbase doctor` reports it
  end if;
  -- Skip the call when there is nothing to do.
  if not exists (select 1 from sellbase.events where processed_at is null and attempts < 8)
     and not exists (
       select 1 from sellbase.checkout_sessions
        where provider = 'stripe' and status = 'open' and expires_at < now()
          and provider_session_id is not null and provider_status in ('unknown', 'open')
     ) then
    return;
  end if;
  perform net.http_post(
    url := v_url,
    headers := jsonb_build_object('Authorization', 'Bearer ' || v_key, 'Content-Type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
end;
$$;

revoke execute on function sellbase.release_checkout_session(uuid),
  sellbase.release_expired_checkouts(),
  sellbase.hold_booking(uuid, uuid, jsonb, timestamptz),
  sellbase.invoke_jobs() from public;
grant execute on function sellbase.release_checkout_session(uuid),
  sellbase.release_expired_checkouts(),
  sellbase.hold_booking(uuid, uuid, jsonb, timestamptz),
  sellbase.invoke_jobs() to service_role;

insert into sellbase.schema_version (version, sellbase_version) values ('0010', '0.3.3');
