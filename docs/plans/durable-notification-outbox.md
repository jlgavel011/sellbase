# Durable notification delivery qualification

## Goal

Commit order and fulfillment effects before contacting the notification provider, then
retry durable messages without letting a stale worker overwrite a newer delivery.

## Work

1. Review the draft queue, retry, scheduler and access-control changes.
2. Fence delivery acknowledgements with the claimed attempt and a database row lock.
3. Test provider failures, lost responses, concurrent workers, reclaimed leases,
   terminal attempts and tenant isolation against an isolated local database.
4. Test scheduler wake-ups with captured HTTP requests and verify payload access with
   pgTAP. No provider calls or real emails are needed for these checks.
5. Run formatting, type checks, lint and applicable API regressions before merging.

## Scope

The queue covers order and booking notifications and booking reminders. Abandoned-cart
email delivery, reminder-only scheduler wake-ups, provider-side delivery confirmation,
and retry after a provider's idempotency window expires remain separate work.

## Local qualification

- 210 API tests passed with no skips, including 15 job tests for concurrency, retry,
  lease fencing, crash recovery, reminders and compatibility with older provider keys.
- 154 pgTAP assertions passed across seven files, including 20 notification queue
  access and scheduler checks.
- The API type check, lint for changed TypeScript and formatting checks passed.

These checks used PostgreSQL 17.12, pgTAP 1.3.3 and Node 24.22.3 with the repository's
locked dependencies. Auth, Storage, Vault and scheduler dependencies were local test
facades, and providers were fakes. This is local database and API qualification;
hosted deployment and real provider delivery require separate acceptance evidence.
