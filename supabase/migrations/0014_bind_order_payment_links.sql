-- Sellbase 0014_bind_order_payment_links
-- Retain the exact session and amount authorized by each issued order payment link.
-- This table stores expectations, not a second payment ledger. A consumed link
-- references its authoritative payment and must never be reset by payment deletion.
--
-- Rollout: quiesce link issuance and old/in-flight webhook effects, then deploy
-- the matching API and webhook handlers together after this migration. Existing
-- unbound sessions require explicit provider reconciliation; do not backfill from
-- webhook metadata. Retain this additive table on code rollback.

create table sellbase.order_payment_links (
  provider text not null check (length(trim(provider)) > 0),
  provider_session_id text not null check (length(trim(provider_session_id)) > 0),
  store_id uuid not null references sellbase.stores on delete cascade,
  order_id uuid not null references sellbase.orders on delete cascade,
  expected_amount bigint not null check (expected_amount > 0),
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  expires_at timestamptz not null,
  payment_id uuid unique references sellbase.payments on delete no action,
  created_at timestamptz not null default now(),
  primary key (provider, provider_session_id)
);

create index on sellbase.order_payment_links (store_id);
create index on sellbase.order_payment_links (order_id);

alter table sellbase.order_payment_links enable row level security;
revoke all on sellbase.order_payment_links from public, anon, authenticated;
grant all on sellbase.order_payment_links to service_role;

comment on table sellbase.order_payment_links is
  'Private issued order-payment expectations. Only a matching verified provider session may consume a link; payment_id references the existing ledger.';
comment on column sellbase.order_payment_links.expires_at is
  'Issued checkout expiry, not a webhook-arrival deadline. Delayed legitimate payment completion remains valid.';

insert into sellbase.schema_version (version, sellbase_version) values ('0014', '0.3.3');
