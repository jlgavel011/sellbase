# Resolve notification dependencies before job transactions

## Reproduced failure

The Edge runtime uses a pool of three database connections. Its notification
factory queries the same pool for sender settings and Vault credentials.
Previously, each outbox worker called that factory while holding a transaction
connection. Three concurrent workers could occupy all three connections, then
each wait indefinitely for another connection to resolve its notification adapter.

A regression test reproduces this with real PostgreSQL, three distinct events,
and a shared three-connection pool. A gate lets all three factories reach their
settings query together. The baseline cannot complete; bounded cleanup closes
only the test's dedicated pool. No hosted service or email provider is involved.

## Correction

Resolve each store's notification adapter before starting the event transaction
and reuse successful resolutions within the worker invocation. Deferred factory
errors are raised only when the claimed event needs a notification, so retry
accounting remains protected by the event lock and unrelated events can proceed.
The locked event's store must still match the prepared adapter's store.

Appointment reminders also resolve their adapter before entering their send
transaction. Pool size and provider timeouts are unchanged.

## Remaining delivery limits

Database savepoints cannot undo external email already accepted by a provider.
The event's provider idempotency key is stable, but [Resend retains those keys
for 24 hours](https://resend.com/docs/dashboard/emails/idempotency-keys); this is
not an unlimited exactly-once guarantee.

The accepted-email/failed-database-commit window still requires a separate
delivery design. In particular, digital grants and random download tokens are
currently created in the sending transaction. Rollback can invalidate links in
an accepted email, while retrying generates different links under the same
provider key. This correction does not solve durable delivery, immutable email
payloads, digital fulfillment recovery, or pending-refund reconciliation.

Tests cover the real connection-pool dependency cycle and preserve locked retry
accounting when adapter resolution fails. They do not identify the cause of any
particular historical hosted timeout or establish actual provider delivery.
