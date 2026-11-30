-- Sellbase 0015_initial_notification_delivery
-- Immediate first notification attempts must not wait for a database clock that
-- moved backwards after enqueueing. Default next_attempt_at and created_at are
-- equal; an explicit first-delivery schedule remains later than created_at.
-- Retry backoff, active leases, retry limits and other wake-up sources are unchanged.
-- Apply with the matching worker eligibility change; an older worker safely leaves
-- these messages queued but cannot deliver them until its clock catches up.
-- Rollback: restore invoke_jobs from 0013. Notification data is unchanged; rolling
-- back can delay first delivery after a clock regression.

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
          and (
            next_attempt_at <= now()
            or (attempts = 0 and next_attempt_at <= created_at)
          )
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

insert into sellbase.schema_version (version, sellbase_version) values ('0015', '0.3.3');
