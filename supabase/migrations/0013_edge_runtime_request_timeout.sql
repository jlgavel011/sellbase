-- Sellbase 0013_edge_runtime_request_timeout
-- Supabase Edge Runtime can freeze a cold isolate for approximately 75 seconds
-- during its first outbound socket operation (see supabase/edge-runtime#738).
-- The worker is durable and claims individual rows idempotently; allow enough
-- time for the HTTP request to return after that runtime stall instead of
-- recording a false pg_net timeout at 30 seconds.
--
-- This is a scheduler-side mitigation, not a fix for the Edge Runtime issue.
-- Keep this below the Edge Function wall-clock limit and retain durable retries.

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
    return;
  end if;
  if not exists (select 1 from sellbase.events where processed_at is null and attempts < 8)
     and not exists (
       select 1 from sellbase.checkout_sessions
        where provider = 'stripe' and status = 'open' and expires_at < now()
          and provider_session_id is not null and provider_status in ('unknown', 'open')
     )
     and not exists (
       select 1 from sellbase.webhook_deliveries
        where status = 'pending' and next_attempt_at <= now()
     )
     and not exists (
       select 1 from sellbase.notification_outbox
        where (
          attempts < 8
          and next_attempt_at <= now()
          and (locked_at is null or locked_at < now() - interval '5 minutes')
        ) or (
          attempts >= 8
          and locked_at < now() - interval '5 minutes'
        )
     ) then
    return;
  end if;
  perform net.http_post(
    url := v_url,
    headers := jsonb_build_object('Authorization', 'Bearer ' || v_key, 'Content-Type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
end;
$$;

revoke execute on function sellbase.invoke_jobs() from public;
grant execute on function sellbase.invoke_jobs() to service_role;

insert into sellbase.schema_version (version, sellbase_version) values ('0013', '0.3.3');
