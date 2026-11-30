-- Capture pg_net requests inside the rolled-back test transaction: no HTTP is sent.
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

create temp table jobs_requests (
  id bigint generated always as identity,
  url text,
  headers jsonb,
  timeout_milliseconds integer
);
-- pg_net sends only after commit. Capture newly queued requests and roll them
-- back, instead of replacing an extension-owned function.
create function pg_temp.invoke_count() returns bigint language plpgsql as $$
declare previous_request_id bigint;
begin
  truncate pg_temp.jobs_requests;
  select coalesce(max(id), 0) into previous_request_id
    from net.http_request_queue where url = 'https://jobs.test/run';
  perform sellbase.invoke_jobs();
  insert into pg_temp.jobs_requests (url, headers, timeout_milliseconds)
  select url, headers, timeout_milliseconds from net.http_request_queue
   where id > previous_request_id and url = 'https://jobs.test/run';
  return (select count(*) from pg_temp.jobs_requests);
end;
$$;

-- The scheduler is global. Hide any pre-existing work only inside this transaction.
update sellbase.events set processed_at = now() where processed_at is null;
update sellbase.notification_outbox set locked_at = now(), next_attempt_at = now() + interval '1 day';
update sellbase.webhook_deliveries set status = 'failed' where status = 'pending';
update sellbase.checkout_sessions set provider_status = 'complete'
 where provider = 'stripe' and status = 'open';
delete from vault.secrets where name in ('sellbase_jobs_url', 'sellbase_jobs_key');

insert into sellbase.stores (id, name, slug, default_currency, country) values
  ('10000000-0000-4000-8000-000000001011', 'Jobs test', 'jobs-wakeup-test', 'USD', 'US');
insert into sellbase.webhook_endpoints (id, store_id, url) values
  ('20000000-0000-4000-8000-000000001011', '10000000-0000-4000-8000-000000001011', 'https://receiver.test/events');
insert into sellbase.webhook_deliveries (id, store_id, endpoint_id, event_type, payload, attempts, next_attempt_at) values
  ('30000000-0000-4000-8000-000000001011', '10000000-0000-4000-8000-000000001011',
   '20000000-0000-4000-8000-000000001011', 'product.updated', '{}', 1, now() - interval '1 minute');

select is(pg_temp.invoke_count(), 0::bigint, 'unconfigured jobs remain a no-op even when a delivery is due');
select sellbase.configure_jobs('https://jobs.test/run', 'test-jobs-key');
select is(pg_temp.invoke_count(), 1::bigint, 'a due webhook retry wakes jobs without a pending source event');
select results_eq(
  $$ select url, headers ->> 'Authorization', timeout_milliseconds from pg_temp.jobs_requests $$,
  $$ values ('https://jobs.test/run'::text, 'Bearer test-jobs-key'::text, 120000::integer) $$,
  'scheduler keeps its configured URL, authorization and timeout'
);

update sellbase.webhook_deliveries set next_attempt_at = now() + interval '2 minutes'
 where id = '30000000-0000-4000-8000-000000001011';
select is(pg_temp.invoke_count(), 0::bigint, 'a leased delivery does not wake another worker before its lease expires');
update sellbase.webhook_deliveries set attempts = 0, next_attempt_at = now() + interval '1 minute'
 where id = '30000000-0000-4000-8000-000000001011';
select is(pg_temp.invoke_count(), 0::bigint, 'a future initial delivery also waits until due');
update sellbase.webhook_deliveries set attempts = 5, next_attempt_at = now()
 where id = '30000000-0000-4000-8000-000000001011';
select is(pg_temp.invoke_count(), 1::bigint, 'the final scheduled retry remains eligible when its backoff expires');
update sellbase.webhook_deliveries set status = 'failed', attempts = 6
 where id = '30000000-0000-4000-8000-000000001011';
select is(pg_temp.invoke_count(), 0::bigint, 'terminal failed deliveries do not repeatedly wake jobs');
update sellbase.webhook_deliveries set status = 'succeeded'
 where id = '30000000-0000-4000-8000-000000001011';
select is(pg_temp.invoke_count(), 0::bigint, 'delivered webhooks do not wake jobs');

insert into sellbase.events (id, store_id, type, entity) values
  ('40000000-0000-4000-8000-000000001011', '10000000-0000-4000-8000-000000001011', 'product.updated', 'product');
select is(pg_temp.invoke_count(), 1::bigint, 'pending outbox events retain their existing wake-up behavior');
update sellbase.events set attempts = 8 where id = '40000000-0000-4000-8000-000000001011';
select is(pg_temp.invoke_count(), 0::bigint, 'exhausted outbox events do not wake jobs');

insert into sellbase.carts (id, store_id, token, currency) values
  ('50000000-0000-4000-8000-000000001011', '10000000-0000-4000-8000-000000001011', 'jobs-wakeup-test-cart', 'USD');
insert into sellbase.checkout_sessions (
  store_id, cart_id, provider, provider_session_id, amount_total, currency,
  lines_snapshot, totals_snapshot, expires_at, provider_status
) values (
  '10000000-0000-4000-8000-000000001011', '50000000-0000-4000-8000-000000001011',
  'stripe', 'cs_jobs_wakeup', 100, 'USD', '[]', '{}', now() - interval '1 minute', 'open'
);
select is(pg_temp.invoke_count(), 1::bigint, 'unconfirmed expired Stripe sessions still wake reconciliation');
update sellbase.checkout_sessions set provider_status = 'complete' where cart_id = '50000000-0000-4000-8000-000000001011';
select is(pg_temp.invoke_count(), 0::bigint, 'confirmed Stripe sessions do not keep waking jobs');


-- A new notification is immediately eligible when its retry timestamp was not
-- scheduled after its enqueue timestamp, even if the database clock moved back.
insert into sellbase.notifications (id, store_id, channel, "to", template) values
  ('60000000-0000-4000-8000-000000001015', '10000000-0000-4000-8000-000000001011',
   'email', 'buyer@test.dev', 'order_confirmation');
insert into sellbase.notification_outbox (notification_id, store_id, payload, created_at, next_attempt_at) values
  ('60000000-0000-4000-8000-000000001015', '10000000-0000-4000-8000-000000001011',
   '{}', now() + interval '1 hour', now() + interval '1 hour');
select is(pg_temp.invoke_count(), 1::bigint, 'an immediate initial notification wakes jobs after a clock regression');
update sellbase.notification_outbox set next_attempt_at = created_at + interval '1 hour'
 where notification_id = '60000000-0000-4000-8000-000000001015';
select is(pg_temp.invoke_count(), 0::bigint, 'an explicitly scheduled initial notification still waits until due');
update sellbase.notification_outbox set attempts = 1, next_attempt_at = created_at
 where notification_id = '60000000-0000-4000-8000-000000001015';
select is(pg_temp.invoke_count(), 0::bigint, 'a future notification retry still waits after a clock regression');
update sellbase.notification_outbox set attempts = 0, locked_at = now()
 where notification_id = '60000000-0000-4000-8000-000000001015';
select is(pg_temp.invoke_count(), 0::bigint, 'an active lease still prevents an initial notification from waking jobs');

select ok(not has_function_privilege('anon', 'sellbase.invoke_jobs()', 'execute'), 'anon cannot invoke the scheduler');
select ok(not has_function_privilege('authenticated', 'sellbase.invoke_jobs()', 'execute'), 'authenticated users cannot invoke the scheduler');
select ok(has_function_privilege('service_role', 'sellbase.invoke_jobs()', 'execute'), 'the service role can invoke the scheduler');

select * from finish();
rollback;
