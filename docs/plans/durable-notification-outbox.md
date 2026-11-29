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

## Upstream review and qualification

This focused stack contains the published PR #12 checkout/scheduler prerequisites and
PR #16 worker-safety changes, followed by the durable notification delta. It excludes
unrelated fork changes. Keep the pull request in draft until its prerequisites are
merged, then rebase so reviewers see the outbox delta on its own.

Run the API and pgTAP suites against this source before publication. Record the exact
commit and results in the pull request; qualification of the larger fork does not
replace qualification of this focused stack. Local service facades and fake providers
do not verify hosted deployment or real provider delivery.
