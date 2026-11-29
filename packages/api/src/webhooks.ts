import { sellbaseError, toErrorResponse } from '@sellbase/core';
import { Hono } from 'hono';
import type { Deps } from './deps.js';
import { fromDbError } from './errors.js';
import { kickJobs } from './jobs.js';
import { completeLiveCheck } from './stripe-live.js';
import { recordCheckoutProviderState } from './checkout-lifecycle.js';

/**
 * Payment provider webhooks (SPEC §8 step 3). Signature first, then the event id is
 * recorded in `processed_webhooks` in the same transaction as its effect, so duplicates
 * and retries are no-ops and a crash never leaves half an order. Live-check receipts
 * mark delivery; their separate durable refund claim controls provider I/O and retries.
 */
export function createWebhooksApp(deps: Deps, basePath = '/sellbase-webhooks') {
  const app = new Hono().basePath(basePath);

  app.post('/:provider', async (c) => {
    const provider = c.req.param('provider');
    try {
      // An absent Stripe signature cannot authenticate; reject it before any store or secret lookup.
      // A present header still requires the adapter's full raw-body signature verification below.
      if (provider === 'stripe' && !c.req.raw.headers.get('stripe-signature')?.trim()) {
        throw sellbaseError(
          'UNAUTHORIZED',
          'Invalid webhook signature.',
          'Check that the webhook_secret matches the one in the provider dashboard.',
        );
      }
      const storeId = await deps.storeId();
      const adapter = await deps.payments(storeId);
      const secrets = await deps.secrets(storeId, provider);
      if (!adapter || adapter.id !== provider || !secrets?.webhook_secret) {
        throw sellbaseError(
          'VALIDATION_ERROR',
          `Webhooks for "${provider}" are not configured.`,
          `Connect ${provider} with a webhook_secret: POST /integrations/${provider}/connect.`,
        );
      }
      const event = await adapter.verifyWebhook(c.req.raw, secrets.webhook_secret).catch(() => {
        throw sellbaseError(
          'UNAUTHORIZED',
          'Invalid webhook signature.',
          'Check that the webhook_secret matches the one in the provider dashboard.',
        );
      });
      const normalized = adapter.mapEvent(event);

      const outcome = await deps.sql.begin(async (tx) => {
        const fresh = await tx`
          insert into sellbase.processed_webhooks (provider, event_id) values (${provider}, ${event.id})
          on conflict do nothing returning event_id`;
        if (fresh.length === 0) return 'duplicate';
        // What the doctor shows: events are arriving, in the mode of the connected key.
        await tx`
          update sellbase.integrations
             set config = config || ${tx.json({ last_webhook_at: deps.now().toISOString(), ...(event.livemode !== undefined ? { last_webhook_livemode: event.livemode } : {}) } as never)}
           where store_id = ${storeId} and provider = ${provider}`;
        if (!normalized) return 'ignored';
        if ('checkout_session_id' in normalized) {
          await recordCheckoutProviderState(tx, {
            storeId,
            provider,
            checkout_session_id: normalized.checkout_session_id,
            ...(normalized.provider_session_id
              ? { provider_session_id: normalized.provider_session_id }
              : {}),
            ...(normalized.type === 'checkout.paid'
              ? { payment: { amount: normalized.amount, currency: normalized.currency } }
              : {}),
            status:
              normalized.type === 'checkout.expired'
                ? 'expired'
                : normalized.type === 'payment.failed'
                  ? 'failed'
                  : 'complete',
          });
        }
        switch (normalized.type) {
          case 'checkout.paid':
            await tx`select sellbase.place_order_from_checkout(${normalized.checkout_session_id}, ${tx.json(
              {
                provider,
                provider_payment_id: normalized.provider_payment_id,
                method: normalized.method,
                amount: normalized.amount,
                currency: normalized.currency,
                raw: normalized.raw,
              } as never,
            )})`;
            return 'order_placed';
          case 'order.balance_paid': {
            const [order] = await tx<{ currency: string }[]>`
              select currency::text as currency from sellbase.orders
               where id = ${normalized.order_id} and store_id = ${storeId} for update`;
            if (!order) {
              throw sellbaseError(
                'NOT_FOUND',
                'Order not found for this store.',
                'Check the order metadata in the provider dashboard.',
              );
            }
            if (!Number.isSafeInteger(normalized.amount) || normalized.amount <= 0) {
              throw sellbaseError(
                'INVALID_AMOUNT',
                'The balance payment amount is invalid.',
                'Reconcile the payment before retrying the event.',
              );
            }
            if (normalized.currency !== order.currency) {
              throw sellbaseError(
                'CURRENCY_MISMATCH',
                'The payment currency does not match this order.',
                'Reconcile the payment against the order before retrying the event.',
              );
            }
            await tx`select sellbase.record_order_payment(${normalized.order_id}, ${tx.json({
              provider,
              provider_payment_id: normalized.provider_payment_id,
              method: normalized.method,
              amount: normalized.amount,
              currency: normalized.currency,
              raw: normalized.raw,
            } as never)})`;
            return 'balance_recorded';
          }
          case 'checkout.expired':
            await tx`select sellbase.release_checkout_session(${normalized.checkout_session_id})`;
            return 'released';
          case 'live_check.paid':
            return 'live_check';
          case 'payment.failed':
            // A terminal async failure, not a retriable card decline in an open session.
            await tx`select sellbase.release_checkout_session(${normalized.checkout_session_id})`;
            return 'released';
          case 'checkout.pending':
            return 'noted'; // keep the hold until a terminal payment event, never just a TTL
        }
      });
      // Deliver files and send the confirmation right away; pg_cron retries if this fails.
      if (outcome === 'order_placed' || outcome === 'balance_recorded') kickJobs(deps);
      // A receipt may have committed before the live-check claim. Revisit duplicates
      // so unclaimed work recovers; the claim prevents another provider refund attempt.
      if (
        (outcome === 'live_check' || outcome === 'duplicate') &&
        normalized?.type === 'live_check.paid'
      )
        await completeLiveCheck(deps, storeId, normalized);
      return c.json({ received: true, outcome });
    } catch (error) {
      const known = fromDbError(error);
      if (!known) console.error('[sellbase-webhooks] unexpected error', error);
      const body = toErrorResponse(known ?? error);
      // Unsuccessful deliveries may be retried by the provider. Checkout validation
      // rolls back its receipt and local changes; live-check retries revisit their claim.
      const status =
        body.error.code === 'INTERNAL_ERROR' ? 500 : body.error.code === 'UNAUTHORIZED' ? 401 : 400;
      return c.json(body, status);
    }
  });

  return app;
}
