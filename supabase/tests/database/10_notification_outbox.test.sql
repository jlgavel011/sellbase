begin;
create extension if not exists pgtap with schema extensions;
select plan(20);

select has_table('sellbase', 'notification_outbox', 'durable notification queue exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'sellbase.notification_outbox'::regclass),
  'notification payload queue has RLS enabled'
);
select is_empty(
  $$ select policyname from pg_policies
      where schemaname = 'sellbase' and tablename = 'notification_outbox' $$,
  'no user-facing RLS policy exposes queued message payloads'
);
select ok(
  not has_table_privilege('anon', 'sellbase.notification_outbox', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),
  'anonymous users cannot read or mutate queued messages'
);
select ok(
  not has_table_privilege('authenticated', 'sellbase.notification_outbox', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),
  'authenticated staff cannot read or mutate queued message bodies or download tokens'
);
select ok(
  (select bool_and(has_table_privilege('service_role', 'sellbase.notification_outbox', privilege))
     from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as privilege),
  'service role can manage queued messages'
);
select ok(
  exists (select 1 from sellbase.schema_version where version = '0012'),
  'schema version records durable notification outbox migration'
);

-- Capture scheduler requests within this rolled-back transaction; no HTTP is sent.
create temp table notification_jobs_requests (
  id bigint generated always as identity,
  url text,
  headers jsonb,
  timeout_milliseconds integer
);
-- pg_net sends only after commit. Capture newly queued requests and roll them
-- back, instead of replacing an extension-owned function.
create function pg_temp.notification_invoke_count() returns bigint language plpgsql as $$
declare previous_request_id bigint;
begin
  truncate pg_temp.notification_jobs_requests;
  select coalesce(max(id), 0) into previous_request_id
    from net.http_request_queue where url = 'https://jobs.test/notifications';
  perform sellbase.invoke_jobs();
  insert into pg_temp.notification_jobs_requests (url, headers, timeout_milliseconds)
  select url, headers, timeout_milliseconds from net.http_request_queue
   where id > previous_request_id and url = 'https://jobs.test/notifications';
  return (select count(*) from pg_temp.notification_jobs_requests);
end;
$$;

-- Hide pre-existing work for these global scheduler checks, then restore it at rollback.
update sellbase.events set processed_at = now() where processed_at is null;
update sellbase.webhook_deliveries set status = 'failed' where status = 'pending';
update sellbase.checkout_sessions set provider_status = 'complete'
 where provider = 'stripe' and status = 'open';
update sellbase.notification_outbox set locked_at = now(), next_attempt_at = now() + interval '1 day';
delete from vault.secrets where name in ('sellbase_jobs_url', 'sellbase_jobs_key');

insert into sellbase.stores (id, name, slug, default_currency, country) values
  ('10000000-0000-4000-8000-000000001012', 'Notification test', 'notification-outbox-test', 'USD', 'US');
insert into sellbase.notifications (id, store_id, channel, "to", template) values
  ('20000000-0000-4000-8000-000000001012', '10000000-0000-4000-8000-000000001012',
   'email', 'buyer@example.test', 'order_confirmation');
insert into sellbase.notification_outbox (notification_id, store_id, payload) values
  ('20000000-0000-4000-8000-000000001012', '10000000-0000-4000-8000-000000001012', '{}');

select is(pg_temp.notification_invoke_count(), 0::bigint, 'unconfigured jobs remain idle with a queued notification');
select sellbase.configure_jobs('https://jobs.test/notifications', 'test-notification-key');
select is(pg_temp.notification_invoke_count(), 1::bigint, 'a due notification wakes jobs after its business event committed');
select results_eq(
  $$ select url, headers ->> 'Authorization', timeout_milliseconds from pg_temp.notification_jobs_requests $$,
  $$ values ('https://jobs.test/notifications'::text, 'Bearer test-notification-key'::text, 120000::integer) $$,
  'notification wake-ups retain the configured URL, authorization and timeout'
);

update sellbase.notification_outbox set next_attempt_at = now() + interval '1 minute'
 where notification_id = '20000000-0000-4000-8000-000000001012';
select is(pg_temp.notification_invoke_count(), 0::bigint, 'future notification retries wait for their backoff');
update sellbase.notification_outbox set next_attempt_at = now(), attempts = 1, locked_at = now()
 where notification_id = '20000000-0000-4000-8000-000000001012';
select is(pg_temp.notification_invoke_count(), 0::bigint, 'an active notification lease does not wake another worker');
update sellbase.notification_outbox set locked_at = now() - interval '6 minutes'
 where notification_id = '20000000-0000-4000-8000-000000001012';
select is(pg_temp.notification_invoke_count(), 1::bigint, 'an abandoned notification lease wakes a recovery worker');
update sellbase.notification_outbox set attempts = 7, locked_at = null
 where notification_id = '20000000-0000-4000-8000-000000001012';
select is(pg_temp.notification_invoke_count(), 1::bigint, 'a due final notification attempt remains eligible');
update sellbase.notification_outbox set attempts = 8, locked_at = now()
 where notification_id = '20000000-0000-4000-8000-000000001012';
select is(pg_temp.notification_invoke_count(), 0::bigint, 'a final attempt still in progress retains its lease');
update sellbase.notification_outbox set locked_at = now() - interval '6 minutes'
 where notification_id = '20000000-0000-4000-8000-000000001012';
select is(pg_temp.notification_invoke_count(), 1::bigint, 'an abandoned final attempt wakes jobs to record terminal failure');
delete from sellbase.notification_outbox
 where notification_id = '20000000-0000-4000-8000-000000001012';
select is(pg_temp.notification_invoke_count(), 0::bigint, 'a drained queue leaves jobs idle');

select ok(not has_function_privilege('anon', 'sellbase.invoke_jobs()', 'execute'), 'anon cannot invoke the scheduler');
select ok(not has_function_privilege('authenticated', 'sellbase.invoke_jobs()', 'execute'), 'authenticated users cannot invoke the scheduler');
select ok(has_function_privilege('service_role', 'sellbase.invoke_jobs()', 'execute'), 'the service role can invoke the scheduler');

select * from finish();
rollback;
