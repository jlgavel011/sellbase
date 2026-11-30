begin;
create extension if not exists pgtap with schema extensions;
select plan(13);

select has_table('sellbase', 'order_payment_links', 'issued payment links have durable expectations');
select ok(
  (select relrowsecurity from pg_class where oid = 'sellbase.order_payment_links'::regclass),
  'issued payment links have RLS enabled'
);
select is_empty(
  $$ select policyname from pg_policies
      where schemaname = 'sellbase' and tablename = 'order_payment_links' $$,
  'no user-facing policy exposes payment-link expectations'
);
select ok(
  not has_table_privilege('anon', 'sellbase.order_payment_links', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),
  'anonymous users cannot read or mutate payment-link expectations'
);
select ok(
  not has_table_privilege('authenticated', 'sellbase.order_payment_links', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),
  'authenticated users cannot read or mutate payment-link expectations'
);
select ok(
  (select bool_and(has_table_privilege('service_role', 'sellbase.order_payment_links', privilege))
     from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as privilege),
  'the service role can manage payment-link expectations'
);
select ok(
  exists (select 1 from sellbase.schema_version where version = '0014'),
  'schema version records issued order-payment binding'
);

insert into sellbase.stores (id, name, slug, default_currency, country) values
  ('10000000-0000-4000-8000-000000001014', 'Payment link test', 'order-payment-link-test', 'MXN', 'MX');
insert into sellbase.orders
  (id, store_id, number, email, currency, subtotal_amount, total_amount) values
  ('20000000-0000-4000-8000-000000001014', '10000000-0000-4000-8000-000000001014',
   1001, 'buyer@example.test', 'MXN', 100, 100);
insert into sellbase.payments
  (id, store_id, order_id, provider, provider_payment_id, kind, amount, currency, status) values
  ('30000000-0000-4000-8000-000000001014', '10000000-0000-4000-8000-000000001014',
   '20000000-0000-4000-8000-000000001014', 'stripe', 'pi_link_constraint', 'balance', 100, 'MXN', 'succeeded');

select lives_ok($$
  insert into sellbase.order_payment_links
    (provider, provider_session_id, store_id, order_id, expected_amount, currency, expires_at, payment_id)
  values
    ('stripe', 'cs_link_constraint', '10000000-0000-4000-8000-000000001014',
     '20000000-0000-4000-8000-000000001014', 100, 'MXN', now() - interval '1 day',
     '30000000-0000-4000-8000-000000001014')
$$, 'a consumed link references the ledger even after its original expiry');

select throws_ok($$
  insert into sellbase.order_payment_links
    (provider, provider_session_id, store_id, order_id, expected_amount, currency, expires_at)
  values
    ('stripe', 'cs_link_constraint', '10000000-0000-4000-8000-000000001014',
     '20000000-0000-4000-8000-000000001014', 1, 'MXN', now())
$$, '23505', null, 'one provider session cannot create a second binding');

select throws_ok($$
  insert into sellbase.order_payment_links
    (provider, provider_session_id, store_id, order_id, expected_amount, currency, expires_at, payment_id)
  values
    ('stripe', 'cs_second_constraint', '10000000-0000-4000-8000-000000001014',
     '20000000-0000-4000-8000-000000001014', 100, 'MXN', now(),
     '30000000-0000-4000-8000-000000001014')
$$, '23505', null, 'a ledger payment cannot consume two issued sessions');

select throws_ok($$
  delete from sellbase.payments where id = '30000000-0000-4000-8000-000000001014'
$$, '23503', null, 'deleting a consumed payment cannot reopen its link');

select throws_ok($$
  insert into sellbase.order_payment_links
    (provider, provider_session_id, store_id, order_id, expected_amount, currency, expires_at)
  values
    ('stripe', 'cs_zero_constraint', '10000000-0000-4000-8000-000000001014',
     '20000000-0000-4000-8000-000000001014', 0, 'MXN', now())
$$, '23514', null, 'balance expectations must have a positive integer amount');

select throws_ok($$
  insert into sellbase.order_payment_links
    (provider, provider_session_id, store_id, order_id, expected_amount, currency, expires_at)
  values
    ('stripe', 'cs_currency_constraint', '10000000-0000-4000-8000-000000001014',
     '20000000-0000-4000-8000-000000001014', 100, 'mxn', now())
$$, '23514', null, 'expectations use the canonical uppercase currency code');

select * from finish();
rollback;
