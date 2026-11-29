-- A local deadline cannot free inventory/slots while Stripe can still accept payment.
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

insert into sellbase.stores (id, name, slug, default_currency, country) values
  ('10000000-0000-4000-8000-000000001010', 'Scarce stock', 'scarce-stock-test', 'MXN', 'MX');
insert into sellbase.products (id, store_id, type, title, slug, status) values
  ('20000000-0000-4000-8000-000000001010', '10000000-0000-4000-8000-000000001010', 'physical', 'Limited item', 'limited-item', 'active'),
  ('20000000-0000-4000-8000-000000001011', '10000000-0000-4000-8000-000000001010', 'service', 'Appointment', 'appointment', 'active');
insert into sellbase.variants (id, store_id, product_id, price_amount, currency) values
  ('30000000-0000-4000-8000-000000001010', '10000000-0000-4000-8000-000000001010', '20000000-0000-4000-8000-000000001010', 10000, 'MXN'),
  ('30000000-0000-4000-8000-000000001011', '10000000-0000-4000-8000-000000001010', '20000000-0000-4000-8000-000000001011', 10000, 'MXN');
insert into sellbase.service_specs (variant_id, store_id, duration_min) values
  ('30000000-0000-4000-8000-000000001011', '10000000-0000-4000-8000-000000001010', 60);
insert into sellbase.resources (id, store_id, name, timezone) values
  ('40000000-0000-4000-8000-000000001010', '10000000-0000-4000-8000-000000001010', 'Single resource', 'UTC');
insert into sellbase.carts (id, store_id, token, currency)
select ('50000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       '10000000-0000-4000-8000-000000001010', 'lifecycle-cart-' || lpad(n::text, 10, '0'), 'MXN'
  from generate_series(1, 5) n;

create temp table t_sessions (key text primary key, id uuid);
create function pg_temp.item() returns jsonb language sql as $$
  select '{"variant_id":"30000000-0000-4000-8000-000000001010","product_id":"20000000-0000-4000-8000-000000001010",
    "product_type":"physical","title":"Limited item","unit_price_amount":10000,"quantity":1,
    "total_amount":10000,"fulfillment_type":"shipment"}'::jsonb;
$$;
create function pg_temp.appointment() returns jsonb language sql as $$
  select '{"variant_id":"30000000-0000-4000-8000-000000001011","product_id":"20000000-0000-4000-8000-000000001011",
    "product_type":"service","title":"Appointment","unit_price_amount":10000,"quantity":1,
    "total_amount":10000,"fulfillment_type":"booking","booking":{
      "resource_id":"40000000-0000-4000-8000-000000001010","starts_at":"2027-01-05T15:00:00Z","ends_at":"2027-01-05T16:00:00Z",
      "occupied_start":"2027-01-05T15:00:00Z","occupied_end":"2027-01-05T16:00:00Z"}}'::jsonb;
$$;
create function pg_temp.totals() returns jsonb language sql as $$
  select '{"currency":"MXN","subtotal_amount":10000,"total_amount":10000}'::jsonb;
$$;
create function pg_temp.stock() returns table (on_hand int, reserved int) language sql as $$
  select on_hand, reserved from sellbase.inventory_levels where variant_id = '30000000-0000-4000-8000-000000001010';
$$;
select sellbase.adjust_inventory('30000000-0000-4000-8000-000000001010', 1, 'initial', 'staff', 'owner');

insert into t_sessions select 'stripe', sellbase.create_checkout_session(
  '50000000-0000-4000-8000-000000000001', 'stripe', jsonb_build_array(pg_temp.item()), pg_temp.totals(), 'buyer@test.dev',
  null, null, '{}', interval '-1 minute');
select is((select provider_status from sellbase.checkout_sessions where id = (select id from t_sessions where key = 'stripe')),
  'unknown', 'new Stripe sessions default to an unconfirmed state, including missing IDs');
select sellbase.release_expired_checkouts();
select sellbase.release_checkout_session((select id from t_sessions where key = 'stripe'));
select results_eq('select * from pg_temp.stock()', $$ values (1, 1) $$, 'cron and direct release retain ambiguous Stripe stock');
select throws_like($$ select sellbase.create_checkout_session('50000000-0000-4000-8000-000000000002', 'stripe',
  jsonb_build_array(pg_temp.item()), pg_temp.totals(), 'other@test.dev') $$,
  'Only 0 left%', 'the last unit cannot be reserved again while its provider outcome is unknown');

update sellbase.checkout_sessions set provider_session_id = 'cs_open', provider_status = 'open'
 where id = (select id from t_sessions where key = 'stripe');
select sellbase.release_expired_checkouts();
select results_eq('select * from pg_temp.stock()', $$ values (1, 1) $$, 'a past-due but payable session keeps the unit');
update sellbase.checkout_sessions set provider_status = 'complete' where id = (select id from t_sessions where key = 'stripe');
select sellbase.release_expired_checkouts();
select results_eq('select * from pg_temp.stock()', $$ values (1, 1) $$, 'completed-but-unpaid or webhook-delayed sessions keep the unit');

select sellbase.place_order_from_checkout((select id from t_sessions where key = 'stripe'),
  '{"provider":"stripe","provider_payment_id":"pi_lifecycle","amount":10000,"currency":"MXN"}');
select sellbase.release_checkout_session((select id from t_sessions where key = 'stripe'));
select results_eq('select * from pg_temp.stock()', $$ values (0, 0) $$, 'a late payment consumes its retained reservation exactly once');
select is_empty($$ select id from sellbase.events where store_id = '10000000-0000-4000-8000-000000001010' and type = 'inventory.oversold' $$,
  'no oversold recovery event is necessary for a delayed webhook');

select sellbase.adjust_inventory('30000000-0000-4000-8000-000000001010', 1, 'new run', 'staff', 'owner');
insert into t_sessions select 'expired', sellbase.create_checkout_session(
  '50000000-0000-4000-8000-000000000002', 'stripe', jsonb_build_array(pg_temp.item()), pg_temp.totals(), 'buyer@test.dev',
  null, null, '{}', interval '-1 minute');
update sellbase.checkout_sessions set provider_status = 'expired' where id = (select id from t_sessions where key = 'expired');
select is(sellbase.release_expired_checkouts(), 1, 'SQL cron releases only provider-confirmed Stripe expiry');
select sellbase.release_checkout_session((select id from t_sessions where key = 'expired'));
select results_eq('select * from pg_temp.stock()', $$ values (1, 0) $$, 'repeated release does not double-decrement reserved stock');

insert into t_sessions select 'other', sellbase.create_checkout_session(
  '50000000-0000-4000-8000-000000000003', 'other-provider', jsonb_build_array(pg_temp.item()), pg_temp.totals(), 'buyer@test.dev',
  null, null, '{}', interval '-1 minute');
select is(sellbase.release_expired_checkouts(), 1, 'other payment adapters retain their existing local TTL semantics');
select results_eq('select * from pg_temp.stock()', $$ values (1, 0) $$, 'other-provider holds are released normally');

insert into t_sessions select 'sandbox', sellbase.create_checkout_session(
  '50000000-0000-4000-8000-000000000004', 'stripe', jsonb_build_array(pg_temp.item()), pg_temp.totals(), 'buyer@test.dev');
update sellbase.checkout_sessions set provider_status = 'not_required' where id = (select id from t_sessions where key = 'sandbox');
select sellbase.release_checkout_session((select id from t_sessions where key = 'sandbox'));
select results_eq('select * from pg_temp.stock()', $$ values (1, 0) $$, 'sandbox direct charges without a hosted session keep their cleanup behavior');

insert into t_sessions select 'booking', sellbase.create_checkout_session(
  '50000000-0000-4000-8000-000000000005', 'stripe', jsonb_build_array(pg_temp.appointment()), pg_temp.totals(), 'buyer@test.dev',
  null, null, '{}', interval '-1 minute');
select throws_like($$ select sellbase.hold_booking('10000000-0000-4000-8000-000000001010', null, pg_temp.appointment(), now() + interval '10 minutes') $$,
  '%no longer available%', 'the independent booking cleanup cannot expire a potentially payable Stripe hold');
update sellbase.checkout_sessions set provider_status = 'complete' where id = (select id from t_sessions where key = 'booking');
select throws_like($$ select sellbase.hold_booking('10000000-0000-4000-8000-000000001010', null, pg_temp.appointment(), now() + interval '10 minutes') $$,
  '%no longer available%', 'a completed-but-unpaid Stripe booking remains exclusive');
update sellbase.checkout_sessions set provider_status = 'failed' where id = (select id from t_sessions where key = 'booking');
select sellbase.release_checkout_session((select id from t_sessions where key = 'booking'));
select lives_ok($$ select sellbase.hold_booking('10000000-0000-4000-8000-000000001010', null, pg_temp.appointment(), now() + interval '10 minutes') $$,
  'a terminal provider failure releases its slot');

select ok(not has_function_privilege('anon', 'sellbase.release_checkout_session(uuid)', 'execute'), 'anon cannot release a session');
select ok(not has_function_privilege('authenticated', 'sellbase.release_checkout_session(uuid)', 'execute'), 'authenticated cannot release a session');
select ok(not has_function_privilege('anon', 'sellbase.release_expired_checkouts()', 'execute'), 'anon cannot invoke cleanup');
select ok(not has_function_privilege('authenticated', 'sellbase.release_expired_checkouts()', 'execute'), 'authenticated cannot invoke cleanup');

select * from finish();
rollback;
