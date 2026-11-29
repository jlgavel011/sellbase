-- Sellbase 0011_webhook_retry_wakeup
-- A delivery can remain pending after its source event has been processed. Wake the
-- worker when its retry is due, including after a crashed worker's lease expires.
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
  if not exists (select 1 from sellbase.events where processed_at is null and attempts < 8)
     and not exists (
       select 1 from sellbase.checkout_sessions
        where provider = 'stripe' and status = 'open' and expires_at < now()
          and provider_session_id is not null and provider_status in ('unknown', 'open')
     )
     and not exists (
       select 1 from sellbase.webhook_deliveries
        where status = 'pending' and next_attempt_at <= now()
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

revoke execute on function sellbase.invoke_jobs() from public;
grant execute on function sellbase.invoke_jobs() to service_role;

insert into sellbase.schema_version (version, sellbase_version) values ('0011', '0.3.3');
