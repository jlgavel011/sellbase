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

### Reconnect claim preservation

Stripe reconnects now refuse with `INVALID_TRANSITION` (HTTP 409) while the
stored live check is unresolved, including legacy `paid` and `refund_failed`
states. The response includes the check ID and a reconciliation hint. The guard
reads the original configuration under the integration row lock before merging
caller config, replacing Vault credentials or recording a connection audit.
The `live_check` config field is server-managed and cannot be supplied through
`integration_connect`, even as `null` or as a claimed successful refund.

A permitted reconnect (no check, or an already `refunded` check) clears the old
verification and webhook evidence in that same transaction as credential
replacement. Provider testing and setup remain outside the transaction. They no
longer clear the live check afterward, so a check reserved while provider testing
is in flight survives the connection result. If the provider test fails, the
replacement credentials remain stored with an error status as before; old
verification evidence is already cleared because it does not verify those keys.

This also blocks same-key reconnects, webhook-secret repairs and live-to-test
changes while unresolved. First reconcile against the original provider account
and retain its evidence; never clear a claim or mark an unpaid checkout refunded
just to rotate keys. This correction does not add an operator cleanup endpoint,
refund retries, durable history, or exact provider-session binding.

Credential concurrency remains a distinct limit. `startLiveCheck` resolves its
adapter and secrets before reserving the check, and overlapping reconnects do not
fence their later account/webhook writes by credential generation. This correction
prevents reconnect from deleting a stored claim; it does not guarantee the account
identity of an adapter already loaded during a concurrent credential change.
Serialize credential operations and live-check starts until that workflow is
separately fenced. Production checkout must remain closed while launch
requirements outside this bounded correction are unresolved.

Stripe can prune API v1 idempotency keys after 24 hours, while live webhook
delivery retries can continue for three days. Reusing an old key is insufficient
evidence that an unresolved operation can safely be repeated.

## Verification

Run against the disposable local database with all published migrations applied:

```sh
pnpm --filter @sellbase/api test:integration test/stripe-live.test.ts test/stripe-live-outcomes.test.ts test/stripe-reconnect.test.ts test/stripe-webhooks.test.ts test/refund-outcomes.test.ts
pnpm --filter @sellbase/api typecheck
```

The new regressions cover pending/failed and ambiguous refunds, lost result
persistence, receipt-before-claim recovery, competing webhook events, money and
payment-ID mismatch, legacy unresolved state, conditional final writes,
competing starts and ambiguous checkout creation. Reconnect regressions cover
unchanged Vault credentials and claims on refusal, reserved-config rejection,
completed-check resets, in-flight checkout/refund work, and starts during provider
testing. They use fake providers and a disposable database; they do not charge a real card or establish hosted acceptance.

References: [Stripe refund statuses](https://docs.stripe.com/api/refunds/object),
[idempotent requests](https://docs.stripe.com/api/idempotent_requests), and
[webhook retry behavior](https://docs.stripe.com/webhooks#automatic-retries).
