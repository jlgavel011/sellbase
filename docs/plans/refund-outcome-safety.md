# Refund outcome safety

## Problem

The refund handler previously marked thrown provider calls as failed, even when
the refund could have succeeded before the response was lost. Retrying then
created another refund row and a new provider idempotency key. Concurrent
requests could also reach the provider before either updated the order total.

Provider-pending refunds were counted as refunded immediately. Conversely, a
provider-declared failure was thrown inside the transaction that saved it, so
the failure status and provider refund ID were rolled back.

## Bounded correction

- Lock the order and check for an existing pending refund before preparing a
  new one. The pending record protects the provider call outside the transaction.
- Keep an ambiguous provider exception pending, with a generic error that does
  not echo provider response bodies, customer details, or credentials.
- Commit the provider's pending or failed result before returning the error.
  Only confirmed success updates refunded totals and queues a refund notice.
- Pause cancellation and restocking when the requested refund is pending.
- Treat Stripe's `canceled` refund status as failed; `pending` and
  `requires_action` remain pending.

The API schema and database schema are unchanged. Successful refunds retain
the existing HTTP idempotency behavior. A pending or ambiguous refund blocks
another attempt, including one made with a different HTTP idempotency key.

## Remaining work

This patch deliberately stops unsafe retries; it does not implement automatic
refund reconciliation. A pending or ambiguous refund requires reconciliation
against the provider before another attempt. Inspect its provider refund ID,
or the `refund-<refund row ID>` idempotency key in provider request logs. Do not
delete the pending record or treat a timeout as proof that no refund occurred.
There is not yet an admin/API action that reconciles a later provider outcome
into local totals and emits the corresponding event exactly once.

Durable request linkage, provider retrieval/webhook reconciliation, and recovery
after a successful provider operation followed by a database failure belong in
that follow-up. Stripe can prune idempotency keys after 24 hours, so replaying an
old unresolved request with the same key is not sufficient evidence of safety.

Refund allocation across multiple payments is also unchanged: the current
handler selects one payment. Deposit-plus-balance orders therefore still need
a separate allocation design before full multi-payment refunds are supported.

## Verification

API regressions cover pending totals and notices, ambiguous errors and retries,
durable failure status, competing requests, and pending cancellation. Adapter
tests cover all five Stripe refund statuses using intercepted HTTP requests.
These tests use a disposable database and fake providers; they do not prove
actual Stripe refund delivery or automatic pending-state reconciliation.

References: [Stripe refund statuses](https://docs.stripe.com/api/refunds/object),
[idempotent requests](https://docs.stripe.com/api/idempotent_requests), and
[refund retrieval](https://docs.stripe.com/api/refunds/retrieve).
