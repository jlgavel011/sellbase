import { sellbaseError, type CheckoutProviderStatus } from '@sellbase/core';
import type { TransactionSql } from 'postgres';
import type { Deps } from './deps.js';

/** Only verified provider responses/webhooks may call this; local timers are not proof. */
export async function recordCheckoutProviderState(
  tx: TransactionSql,
  input: {
    storeId: string;
    provider: string;
    checkout_session_id: string;
    provider_session_id?: string;
    status: CheckoutProviderStatus | 'failed';
  },
) {
  const [session] = await tx<{ provider_session_id: string | null; status: string }[]>`
    select provider_session_id, status from sellbase.checkout_sessions
     where id = ${input.checkout_session_id} and store_id = ${input.storeId}
       and provider = ${input.provider} for update`;
  if (!session) {
    throw sellbaseError(
      'NOT_FOUND',
      'Checkout session not found for this store and provider.',
      'Check the checkout metadata in the provider dashboard.',
    );
  }
  if (
    (input.provider === 'stripe' && !input.provider_session_id) ||
    (session.provider_session_id &&
      input.provider_session_id &&
      session.provider_session_id !== input.provider_session_id)
  ) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'The provider session does not match this checkout.',
      'Reconcile the checkout metadata before retrying the event.',
    );
  }
  if (session.status !== 'open') return false;
  await tx`
    update sellbase.checkout_sessions
       set provider_session_id = coalesce(provider_session_id, ${input.provider_session_id ?? null}),
           provider_status = ${input.status}, provider_checked_at = now(), provider_last_error = null
     where id = ${input.checkout_session_id}`;
  return true;
}

/**
 * The database-only cron cannot contact Stripe. Jobs attempt cancellation, then retain
 * stock unless Stripe confirms expiry. A completed session waits for its payment webhook.
 */
export async function reconcileCheckoutExpirations(
  deps: Deps,
  options: { limit?: number; storeId?: string } = {},
) {
  const { sql } = deps;
  const due = await sql<
    { id: string; store_id: string; provider: string; provider_session_id: string }[]
  >`
    select id, store_id, provider, provider_session_id from sellbase.checkout_sessions
     where status = 'open' and provider = 'stripe' and expires_at < now()
       and provider_session_id is not null and provider_status in ('unknown', 'open')
       ${options.storeId ? sql`and store_id = ${options.storeId}` : sql``}
     order by provider_checked_at nulls first, expires_at limit ${options.limit ?? 50}`;

  const budget = new AbortController();
  const timeout = setTimeout(() => budget.abort(), 10_000);
  try {
    for (const session of due) {
      if (budget.signal.aborted) break;
      try {
        const adapter = await deps.payments(session.store_id);
        if (adapter?.id !== session.provider || !adapter.expireCheckout) {
          throw new Error('The connected payment adapter cannot confirm checkout expiry.');
        }
        const status = await adapter.expireCheckout({
          signal: budget.signal,
          provider_session_id: session.provider_session_id,
          checkout_session_id: session.id,
          store_id: session.store_id,
        });
        await sql.begin(async (tx) => {
          const open = await recordCheckoutProviderState(tx, {
            storeId: session.store_id,
            provider: session.provider,
            checkout_session_id: session.id,
            provider_session_id: session.provider_session_id,
            status,
          });
          if (open && status === 'expired') {
            await tx`select sellbase.release_checkout_session(${session.id})`;
          }
        });
      } catch {
        // Avoid persisting provider response bodies, which may contain credentials or PII.
        // Rotation of provider_checked_at also prevents one failing session starving others.
        await sql`
        update sellbase.checkout_sessions
           set provider_checked_at = now(),
               provider_last_error = 'Expiry could not be confirmed. Stock remains reserved; check the connected Stripe account and retry jobs.'
         where id = ${session.id} and status = 'open'`;
      }
    }
  } finally {
    clearTimeout(timeout);
  }
}
