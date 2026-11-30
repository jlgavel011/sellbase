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

## Issued balance-link binding

The first correction above validated balance orders, currencies and positive
amounts, but did not retain the provider session or expected amount from link
creation. A signed event for an unissued session could therefore credit a
same-store order using its metadata alone.

- Add the private `order_payment_links` table in migration `0014`. It retains
  each issued provider session, its locked order/store, exact expected amount,
  currency and expiry. A unique nullable `payment_id` references the existing
  ledger after consumption; there is no second credited total or payment status.
- Persist the expectation and existing creation timeline together, before
  returning the link URL. Duplicate provider sessions cannot overwrite an
  existing link's identity or expectation.
- Require `provider_session_id` on normalized balance completions. Within the
  existing webhook transaction, lock the issued link and its store-scoped order,
  validate the exact session/order/amount/currency, and attach the verified
  ledger payment after recording it. A consumed link accepts only the same
  matching payment; an unrelated existing payment is never reassigned.
- Keep receipts and all effects transactional. Reject unissued, legacy-unbound,
  mismatched and conflicting events without committing their receipts, so a
  corrected or reconciled event can be retried.
- Preserve partial-payment and overpayment policy: compare the event to its
  issued amount, not the current order balance. An expired link can still have
  a delayed legitimate completion; expiry is not a webhook-arrival deadline.

The schema is additive and has no metadata-derived backfill. Before rolling out,
quiesce balance-link issuance and old/in-flight webhook effects, apply the
migration, and deploy the matching API and webhook handlers together. Review
existing links against authoritative provider evidence before resuming; retire
unpaid old sessions before reissuing links, and reconcile already-paid sessions
without collecting them again. Otherwise old API instances can still issue
unbound links, while old webhook instances can credit bound links without
recording their consumption. These transitional events fail closed under the
new handler and need explicit reconciliation.

A provider create that succeeds before local persistence fails can leave an
orphan session. The URL is not returned, its unbound webhook receipt rolls back,
and recovery requires provider reconciliation. This correction does not add a
reconciliation endpoint or claim to solve provider-create recovery. Leave the
additive table on rollback: an old webhook handler reopens metadata-only credit,
and an old API with the new handler creates unbound links. Do not drop retained
expectations or clear consumed payment references to make retries pass.

Live-check refund behavior and refund allocation remain outside this correction.
See [the binding decision](../decisions/0020-order-payment-link-binding.md).

## Verification

Run adapter field/state regressions plus signed webhook integration tests for
mismatched amounts and currencies, rollback and corrected retry, provider-session
matching, deposit totals, concurrent/reordered events, and balance tenant isolation.
Run the existing deposit and payment-outcome suites alongside these tests.

Add signed balance regressions for unissued sessions, same-store cross-order
and cross-store references, positive/zero/negative amount mismatches, currency
mismatches, same/different-payment replays, ledger collisions, concurrent
completions, valid partial links and delayed completion. Confirm a rejected
event leaves the order, ledger and receipt unchanged. Test issuance collisions,
transactional binding, private-table access and schema-version reporting.

The tests use synthetic Stripe signatures and fake checkout creation; they make
no Stripe API requests and do not establish hosted deployment acceptance.

References:

- <https://docs.stripe.com/checkout/fulfillment.md?ui=full-page>
- <https://docs.stripe.com/webhooks>
