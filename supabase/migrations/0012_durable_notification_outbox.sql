-- Sellbase 0012_durable_notification_outbox
-- Queue rendered notification payloads transactionally, then deliver outside the
-- business transaction. A provider timeout or worker crash must not roll back the
-- order, inventory, digital-grant, or booking effects that created the notification.
--
-- The payload contains recipient data and may contain download links or calendar
-- attachments. Keep it service-role-only; the admin-visible notifications table stores
-- delivery metadata, not message bodies.
--
-- Rollback: stop the jobs function and drain/reconcile pending notification_outbox rows
-- before dropping this table. Dropping it discards queued messages.

create table sellbase.notification_outbox (
  notification_id uuid primary key references sellbase.notifications on delete cascade,
  store_id uuid not null references sellbase.stores on delete cascade,
  order_id uuid references sellbase.orders on delete set null,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  attempts int not null default 0 check (attempts between 0 and 8),
  next_attempt_at timestamptz not null default now(),
  locked_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index notification_outbox_due
  on sellbase.notification_outbox (next_attempt_at, created_at)
  where attempts < 8;

alter table sellbase.notification_outbox enable row level security;
revoke all on sellbase.notification_outbox from public, anon, authenticated;
grant all on sellbase.notification_outbox to service_role;

create trigger set_updated_at before update on sellbase.notification_outbox
  for each row execute function sellbase.set_updated_at();

comment on table sellbase.notification_outbox is
  'Private durable queue of rendered provider messages. Service-role-only because payloads may contain customer PII, download tokens and attachments.';

insert into sellbase.schema_version (version, sellbase_version) values ('0012', '0.3.0');


-- Wake the worker for due notifications even when every source business event is
-- already processed. Also wake it to finalize an exhausted lease left by a crash.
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
    timeout_milliseconds := 30000
  );
end;
$$;

revoke execute on function sellbase.invoke_jobs() from public;
grant execute on function sellbase.invoke_jobs() to service_role;
