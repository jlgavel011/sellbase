# 0020 — Bind order payment links to issued provider sessions

**Status:** accepted for the candidate · Migration: `0014_bind_order_payment_links.sql`

## Context

Storefront checkouts retain their expected provider session, amount and currency.
Order payment links previously discarded the returned session ID. A valid Stripe
signature plus order metadata did not establish which link Sellbase had issued.

## Decision

Store one private `order_payment_links` row per issued provider session. Its
order/store and expected amount/currency are immutable in application code. The
existing locked-order transaction persists the row and creation timeline before
returning the URL. Session collisions fail; they never update an older binding.

The webhook must match that row and the store-scoped order before recording a
balance payment. It references the authoritative payments ledger with a unique
nullable `payment_id`, rather than maintaining another payment status or credited
total. A consumed link accepts only the same ledger identity, order, amount and
currency. Existing unrelated payments cannot be attached to a new link. Receipt
insertion, ledger effects and link consumption share one database transaction.

The table enables RLS, has no user policies, revokes public/anonymous/authenticated
access and explicitly grants the service role access. Insertion uses the locked
order's ID and store ID. The payment FK never clears consumption on deletion.

Exact issued amounts preserve partial links and existing overpayment policy.
Expiry is informational for webhook validation: delayed legitimate completion
remains valid. Unknown old sessions fail closed; metadata is not a backfill source.

## Consequences and rollout

Migration `0014` is additive. Quiesce balance-link issuance and old/in-flight
webhook effects while applying it and deploying the matching API and webhook
handlers. Either mixed-code ordering otherwise creates links or ledger payments
without the new binding/consumption evidence. Reconcile that population and
existing legacy links explicitly using provider evidence before resuming.

A successful provider create followed by failed local persistence remains an
orphan-session boundary. The URL is not returned; unbound events fail without a
committed receipt and can be retried after reconciliation. No new recovery
endpoint, provider reconciliation call or refund-allocation policy is added.

Retain the additive table if rolling back. An old webhook handler restores the
metadata-only credit behavior; an old API creates links the new handler rejects.
Never clear a consumed payment reference or infer a binding from webhook metadata
to work around those boundaries.
