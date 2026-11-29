# Stripe payment validation

## Problem

A verified webhook authenticates the provider event but does not prove its
amount and currency match the intended Sellbase checkout. The normal checkout
route already binds provider sessions under a store-scoped lock, while the
balance-payment path has not checked the target order's store or currency.

## Bounded correction

- Validate the runtime shape of supported Stripe Checkout events before mapping
  them, after ignoring sessions without a Sellbase reference or metadata marker.
  Unrelated setup/subscription sessions can have nullable payment fields.
  Accept only supported payment statuses, require `paid` on asynchronous
  success, and allow `no_payment_required` only for a zero total. Positive paid
  checkouts require a PaymentIntent ID. Failed/expired events with contradictory
  paid status cannot release reservations. The PaymentIntent field must use its
  `pi_` object prefix and cannot contain whitespace or a client-secret suffix;
  the opaque ID tail has no fixed length or alphanumeric-only restriction.
- Compare paid checkout amounts with `checkout_sessions.amount_total` and the
  stored currency while holding the existing checkout lock. The amount due now
  can be a deposit; `totals_snapshot.total_amount` remains the full order total.
- Lock balance orders by both order and store ID, and validate their payment
  currency and positive integer amount before calling `record_order_payment`.
- Keep receipt insertion and business changes in the same transaction, so a
  rejected event can be corrected and retried without a committed receipt.

No database schema, live-check refund behavior, or refund allocation changes are
included. Durable expected-payment records for balance links remain follow-up
work: this change does not claim to validate a balance payment against its
original provider session or intended charge amount.

## Verification

Run adapter field/state regressions plus signed webhook integration tests for
mismatched amounts and currencies, rollback and corrected retry, provider-session
matching, deposit totals, concurrent/reordered events, and balance tenant isolation.
Run the existing deposit and payment-outcome suites alongside these tests.

The tests use synthetic Stripe signatures and fake checkout creation; they make
no Stripe API requests and do not establish hosted deployment acceptance.

References:

- <https://docs.stripe.com/checkout/fulfillment.md?ui=full-page>
- <https://docs.stripe.com/webhooks>
