# ADR 0017: Durable notification delivery

**Status:** Proposed

## Context

Order, fulfillment and booking notifications are side effects of business events. Sending email while the event transaction is open couples database locks and connections to a remote provider. A provider can accept a message and then lose its response, or the database transaction can fail after the provider accepted the send. A transaction rollback cannot undo an email.

The previous implementation also resolved notification adapters from inside the event transaction. That contributed to a three-connection pool deadlock when concurrent workers each held a transaction connection while their adapter factory needed another connection.

## Decision

Persist the rendered message in a private `sellbase.notification_outbox` row in the same transaction as the business effects and visible `sellbase.notifications` record. Commit the business transaction before contacting the email provider.

A separate worker:

1. Selects due rows and claims each with a short transaction and a lease update.
2. Resolves the provider adapter and sends the message after the claim transaction has committed.
3. Persists and reuses the existing event/template or booking/reminder idempotency key. This also preserves provider deduplication when an older worker sent the message but failed before committing its transaction during an upgrade.
4. Locks and rechecks the claimed attempt before recording success or failure. The attempt counter is monotonic, so a stale worker cannot overwrite a newer lease, remove its payload or add a duplicate timeline entry.
5. Records provider success and removes the private payload, or schedules bounded retries with exponential backoff.
6. Marks the visible notification failed when eight attempts are exhausted. A worker that disappears during the final attempt leaves an ambiguous provider outcome for operator review.

A worker crash leaves a lease that becomes reclaimable after five minutes. The provider call never holds a database transaction or connection. The private payload table has RLS enabled and no anon/authenticated grants or user-facing policies; only the service role can read or mutate queued message bodies.

The existing booking `reminder_*_sent_at` columns now record successful queueing. Actual provider acceptance remains visible in `notifications.status`. Claiming the reminder timestamp and inserting its message happen in one transaction. A delivery failure therefore leaves one retryable message instead of preventing another attempt at the reminder.

## Delivery guarantees and limits

This is durable, at-least-once delivery with provider idempotency, not a universal exactly-once guarantee. Resend documents a 24-hour idempotency-key retention window; the bounded exponential retry schedule is designed to remain within that window. A prolonged provider outage, a worker that remains unavailable beyond the retention window, or a future adapter with weaker idempotency can still permit a duplicate after an ambiguous send. A terminal failure remains visible for operator action. See [Resend's idempotency-key behavior](https://resend.com/changelog/idempotency-keys).

The rendered payload is a snapshot. Digital download links and calendar attachments may have their own expiration rules; retries must not be mistaken for renewed grants. A future change should refresh expiring digital access safely rather than silently extending a customer's entitlement.

## Scope

This migration covers order confirmations, order status/refund/shipping notices, booking changes and scheduled booking reminders. Automatic abandoned-cart recovery and manually requested recovery emails still use their existing direct-send path and require a separate follow-up before all email delivery can be described as durable.

Stripe remains the owner of payment processing and payment receipts. Sellbase remains responsible for order and fulfillment messages because those carry business state, download access, booking details and tracking information that Stripe does not own.
