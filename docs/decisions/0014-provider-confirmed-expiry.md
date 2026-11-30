# 0014 — Provider-confirmed checkout expiry

**Status:** accepted · Migration: `0010_stripe_reservation_lifecycle.sql` · Supersedes the expiry policy in ADR 0006 and extends ADR 0008.

## Decision

A Stripe reservation is released only after a verified terminal provider outcome. The 15-minute stock and 35-minute booking deadlines are targets for jobs to request cancellation, not evidence that a payment is impossible. Jobs retrieve the session, explicitly expire it if open, and release only on confirmed `expired`. An expiration error is followed by retrieval because payment may have won the race or the response may have been lost. Expiry calls have a five-second deadline and reconciliation a ten-second budget; fulfillment and notification work runs first. An exhausted budget retains the hold for a later run. A `complete` session, including unpaid asynchronous payment, keeps its hold for the payment webhook.

`checkout_sessions.provider_status` defaults to `unknown`, including pre-upgrade sessions. `release_checkout_session`, SQL cron, booking cleanup, and availability all respect that state. Verified webhooks match store, provider and provider-session identity; their state change and order/release effect share a transaction. The session row is locked before its holds. Duplicate or delayed expiry cannot release a completed order's stock.

Creation errors are ambiguous: a provider session can exist even when its response or local ID update failed. Such holds remain reserved. A signed event can bind the missing provider ID; otherwise an operator reconciles Stripe's request log and metadata. We deliberately do not replay old create requests: Stripe may prune idempotency keys after 24 hours. This trades temporarily unavailable stock for avoiding a second sale of a scarce item. The recovery procedure is in the [English](../guides/checkout-reservations.md) and [Spanish](../guides/reservas-checkout.md) guides.

Other adapters keep their existing TTL semantics. Manual orders, balances and deposit amounts are unchanged. Sandbox direct charges explicitly use `not_required` because they never create a hosted session. The legacy paid-after-release recovery remains for historical sessions; it is not the normal expiry strategy. Jobs never synthesize a paid order from polling.

## Sources

- [Stripe limited inventory](https://docs.stripe.com/payments/checkout/managing-limited-inventory): configured expiry must be 30 minutes to 24 hours; manual expiry can cancel an open session earlier.
- [Stripe expire API](https://docs.stripe.com/api/checkout/sessions/expire): an expired session cannot be completed; expiring a non-open session returns an error.
- [Stripe idempotency](https://docs.stripe.com/api/idempotent_requests): API v1 replays results, including failures, and keys can be pruned after 24 hours.

## Decisión en español

Una reserva de Stripe se libera solo tras confirmar un resultado terminal del proveedor. Los plazos de 15/35 minutos disparan la solicitud de expiración; no liberan stock por sí solos. Una sesión completada, incluso con pago pendiente, conserva el hold hasta recibir el webhook del pago. Errores de red, claves desconectadas o un ID ausente conservan el inventario y requieren reintento o conciliación. Cron SQL y la limpieza independiente de citas obedecen la misma protección. Se mantienen pedidos manuales, anticipos, saldos y los otros adaptadores.
