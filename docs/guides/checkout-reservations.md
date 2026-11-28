# Checkout reservations and Stripe expiry

[Español](reservas-checkout.md)

Sellbase protects limited inventory by keeping a Stripe checkout's stock and booking slots until the provider confirms the session can no longer be paid. A timer or failed HTTP request is not enough to release a reservation.

## Lifecycle

| Situation                                                                                 | Result                                                                                                                                               |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inventory target reaches 15 minutes; a booking checkout reaches 35 minutes                | Jobs retrieve the Stripe session and request expiry if it is still open.                                                                             |
| Stripe confirms `expired`                                                                 | The session, stock reservations and held bookings are released together.                                                                             |
| Verified `checkout.session.expired` or terminal asynchronous failure webhook              | Release immediately and idempotently. A card decline that allows retry is not a terminal event.                                                      |
| Stripe reports `complete`, including an unpaid asynchronous payment                       | Keep the hold until the payment's terminal webhook. A completed session is not evidence that stock is free.                                          |
| Paid webhook is delayed or duplicated                                                     | Keep stock reserved until the first verified paid event consumes it; later delivery cannot create another order or consume stock again.              |
| Creation, expiry or retrieval times out; credentials are missing; Stripe returns an error | Keep stock reserved. Expiry jobs retry known open sessions; uncertain creation with no saved provider ID needs a webhook or operator reconciliation. |

Stripe's configured Checkout expiry must be at least 30 minutes, while its expire API can close an open session sooner. Sellbase still requests at least 31 minutes when creating Stripe Checkout, then jobs explicitly cancel it at the local target. If jobs are delayed or unavailable, the item remains reserved until provider confirmation arrives. See [Stripe limited-inventory guidance](https://docs.stripe.com/payments/checkout/managing-limited-inventory) and the [expire API](https://docs.stripe.com/api/checkout/sessions/expire).

Fulfillment and notification jobs run before provider reconciliation. Expiry operations have a five-second deadline and share a ten-second reconciliation budget per run, so a provider outage cannot stall order delivery. Unprocessed sessions retain their holds for the next run.

`expires_at` returned by Sellbase is the cancellation target, not a promise that stock becomes available at that exact instant. The original provider session can never be used as a recovery link after confirmed expiry; start a new checkout and reserve stock again.

## Upgrade an existing installation

1. Back up the database and pause new checkout traffic during the upgrade. Review sessions that were already locally expired before this fix: migration 0010 cannot recover stock that a previous version already released.
2. Run the normal `sellbase upgrade --dry-run`, review migration `0010_stripe_reservation_lifecycle.sql`, then run `sellbase upgrade` from the release containing it. Apply the database migration **before** the matching API, webhook and jobs bundles. Database guards also prevent an old API instance from releasing an uncertain Stripe checkout during rollout.
3. Deploy all three functions together. Verify `sellbase doctor` reports schema `0010`, Stripe webhooks arrive, and the jobs schedule is configured. The SQL-only expiry schedule is safe to leave enabled; it does not attempt unverified Stripe releases. The jobs scheduler now wakes for due Stripe sessions even when the event outbox is empty.
4. Before reopening checkout, reconcile any legacy locally expired Stripe session that may still be payable. Expire an open, unpaid session at Stripe. If it was paid, replay its verified webhook and inspect inventory/order exceptions before selling the same item again. Historical oversold or booking-conflict events remain visible; this migration cannot undo an earlier sale.
5. In test mode, reserve the last unit, make the local deadline pass, and verify another buyer cannot purchase it until provider expiry is confirmed. Also delay the paid webhook and verify the unit stays reserved. Run the repository's pgTAP, integration, Playwright and clean-install acceptance gates before production deployment.

Migration 0010 adds `provider_status`, `provider_checked_at` and `provider_last_error` to the existing RLS-protected checkout table. Replacement functions keep their private execution grants. It changes no catalog, prices, orders, manual-order flow, deposit totals or balance payments. Other payment adapters retain their current local expiry behavior; this guarantee currently applies to the built-in Stripe adapter.

## Investigate a hold that remains reserved

This read-only query shows open Stripe sessions beyond their local target:

```sql
select id, provider_session_id, provider_status, expires_at,
       provider_checked_at, provider_last_error
  from sellbase.checkout_sessions
 where provider = 'stripe' and status = 'open' and expires_at < now()
 order by expires_at;
```

For `provider_status = 'complete'`, check Stripe's payment outcome and resend the original signed completion, asynchronous success or asynchronous failure event as appropriate. Sellbase does not create orders from the browser return page or from the jobs poll. A pending asynchronous payment may outlive the Checkout page; its hold must outlive that page too.

For a saved provider ID with `unknown` or `open`, restore the correct connected account, test/live mode and credentials, then run jobs again. Retrieval validates both Sellbase IDs in the Stripe session metadata. A 404, a disconnected account, a wrong key or an API timeout does not prove a session was never payable.

For a **missing provider ID**, inspect Stripe request logs using the Sellbase checkout UUID/idempotency key and metadata. A timed-out create may have succeeded. A later signed expiry or payment event automatically records the missing ID and releases or consumes its hold. If the event is missing, identify and verify the existing Stripe session, attach its ID to that one open Sellbase row using a privileged database connection, then retry jobs or resend the signed payment event. Keep an audit record of the verified provider evidence. If Stripe confirms no session was created, reconcile that individual reservation with an operator; do not bulk-mark unknown sessions as failed or expired based on age or absence from a search.

Do not replay an old create request as a lookup. Stripe can prune idempotency keys after 24 hours and a retry can create another session; see [Stripe idempotency](https://docs.stripe.com/api/idempotent_requests). Missing-ID creation failures that produce no webhook can hold inventory indefinitely until an operator resolves them. This deliberate limitation prevents ambiguous provider errors from reselling a scarce item.

## Rollback

Prefer a forward fix. Reverting the guards restores the original overselling risk. If rollback is necessary, stop checkout and jobs, reconcile payable sessions, then restore the previous function definitions before dropping the three columns. The migration header lists the source definitions; `scripts/acceptance.mjs` exercises that rollback fixture and upgrade path on a local test database. Never run the acceptance fixture against production.
