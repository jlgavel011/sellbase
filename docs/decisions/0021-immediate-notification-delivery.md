# ADR 0021: Immediate notification delivery across clock regressions

## Context

Transactional confirmations and booking notices enter `notification_outbox` ready
for their first delivery. Both `created_at` and `next_attempt_at` default to the
enqueue transaction's `now()`. A later database wall-clock reading can be earlier
than that timestamp, so gating every attempt on `next_attempt_at <= now()` can
leave an already-rendered first message unattempted.

A preserved local booking failure had a processed source event, a rendered queued
message, zero delivery attempts, no lease and no error. Later sequential event
timestamps were earlier. This establishes the timestamp ordering and the pending
state; the mechanism that changed the observed database time remains unverified.

## Decision

The worker scan, atomic claim and scheduler wake-up use the same eligibility rule:
a notification is due when its timestamp is due, or when it has never been
attempted and its requested delivery time is no later than its creation time.
The latter is an immediate message, not a scheduled one.

This exception requires `attempts = 0` and `next_attempt_at <= created_at`.
Explicitly scheduled first messages retain `next_attempt_at > created_at`.
Retries continue to respect their due time even if their timestamps precede the
original creation timestamp. Active leases, fencing, attempt limits, store
filters and provider idempotency remain unchanged.

Migration 0015 updates only `invoke_jobs` and the schema-version ledger. Apply it
with the matching worker code. Older workers leave newly eligible messages queued
until their clock catches up; no notification data is rewritten or discarded.

## Verification

Integration tests seed equal future enqueue/due timestamps without changing any
host or database clock. They require one delivery, then no duplicate. Separate
controls retain a future first schedule, future retry and active lease. Scheduler
tests assert the same cases inside the existing rolled-back pg_net capture
transaction, so no HTTP request is sent.
