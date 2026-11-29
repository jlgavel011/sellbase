# Live-check refund outcome safety

## Bounded correction

The real-money verification previously treated a pending refund as successful.
It also committed the webhook receipt before starting the refund, then skipped
that work on duplicate delivery. An exception or crash could strand the check.

The integration now reserves the current check before creating its provider
checkout. Another start cannot replace an unresolved check, including an unpaid
checkout or a failed refund. Creation errors retain the pending check because
the provider may have accepted the request before its response was lost.

For a matching payment, the handler validates the recorded amount and currency
and any already-bound payment ID. A short database transaction claims one refund
attempt and records its audit entry. Provider I/O runs after commit. Duplicate
webhooks revisit the check, so a receipt committed before a claim no longer
prevents recovery. Concurrent events can claim only one attempt.

Only provider `succeeded` marks the check `refunded` and makes the doctor green.
Provider pending, failed and ambiguous outcomes remain visibly unresolved. Known
refund IDs are saved. Provider exceptions are not copied into config or responses.
A database failure after provider success leaves the durable claim unresolved;
redelivery does not issue another refund. Conditional result persistence cannot
overwrite a later reconciliation or a different current check.

## Limits and operator recovery

This is a fail-safe boundary, not automatic refund reconciliation. A crash after
claiming but before the provider call is indistinguishable locally from a lost
response after provider acceptance. Both remain `refund_pending`. Legacy `paid`
or `refund_failed` states also require review before a new attempt. There is no
automatic retry, refund polling, refund-event handler, or reconciliation endpoint.

Use the recorded payment ID and, when available, refund ID to read the provider
outcome. If the refund ID was not saved, inspect the provider request identified
by `live-check-refund-<live_check_id>`. Verify amount, currency and successful
refund total before reconciling the stored check. Do not repeat an unresolved
refund, discard its claim, or mark a never-paid/expired checkout as refunded to
unblock a new start. A never-paid checkout needs provider-confirmed terminal
status and operator-assisted cleanup with its evidence retained.

Reconnecting Stripe still clears the singleton live-check configuration. That
credential workflow is unchanged here: retain and reconcile unresolved evidence
before reconnecting or replacing integration config. Durable history across key
changes, exact provider-session binding and automated reconciliation remain
separate work. Production checkout must remain closed while launch requirements
outside this bounded correction are unresolved.

Stripe can prune API v1 idempotency keys after 24 hours, while live webhook
delivery retries can continue for three days. Reusing an old key is insufficient
evidence that an unresolved operation can safely be repeated.

## Verification

Run against the disposable local database through migration `0012`:

```sh
pnpm --filter @sellbase/api test:integration test/stripe-live.test.ts test/stripe-live-outcomes.test.ts test/stripe-webhooks.test.ts test/refund-outcomes.test.ts
pnpm --filter @sellbase/api typecheck
```

The new regressions cover pending/failed and ambiguous refunds, lost result
persistence, receipt-before-claim recovery, competing webhook events, money and
payment-ID mismatch, legacy unresolved state, conditional final writes,
competing starts and ambiguous checkout creation. They use fake providers and a
disposable database; they do not charge a real card or establish hosted acceptance.

References: [Stripe refund statuses](https://docs.stripe.com/api/refunds/object),
[idempotent requests](https://docs.stripe.com/api/idempotent_requests), and
[webhook retry behavior](https://docs.stripe.com/webhooks#automatic-retries).
