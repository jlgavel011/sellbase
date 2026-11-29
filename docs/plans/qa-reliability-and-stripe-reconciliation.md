# QA reliability and Stripe reconciliation

## Baseline and scope

Start from fork main `d66dd061f7d5e53149f6b97d3a1b7e58732bc779`.
Production checkout remains closed. Hosted checks belong in an isolated acceptance
project and Stripe test mode. Provider email checks use only an explicitly approved
recipient. Historical provider evidence retains its original source identity.

## Implemented corrections

- Emit metadata-only worker phase diagnostics with correlated request, execution
  and boot identifiers, sanitized error codes, database endpoint classification,
  and separate phase and total durations. Diagnostic failures cannot interrupt
  business work. Unauthorized requests do not run the worker.
- Freeze the effective email sender in the durable payload before provider I/O.
  Persist it under the existing claim fence and preserve it across retries.
- Bound Resend requests, including response-body reads, to ten seconds. Require a
  nonempty provider acceptance ID before acknowledging delivery.
- Validate supported Stripe Checkout event shapes and state combinations while
  ignoring unrelated sessions. Compare a paid checkout with its persisted charge
  amount, currency, store and provider-session binding. Deposits compare with the
  amount due now. Balance payments enforce tenant, currency and positive-integer
  checks; expected balance-session persistence remains outstanding.
- Reserve live checks before checkout creation and claim one refund attempt before
  provider I/O. Preserve pending, failed and unknown outcomes with known refund IDs.
  Duplicate delivery can recover work not yet claimed; ambiguous attempts require
  reconciliation and cannot be repeated automatically.
- Make order fixtures follow their exact checkout, cancellation event and notification.
  Capture real pg_net requests inside rolled-back SQL fixtures instead of replacing
  extension-owned functions.
- Make documentation imports, line-ending comparisons and CLI path fixtures portable
  on Windows.

## Local validation

The final combined engine run passed **250 API tests across 24 files**. The complete
adapter suite passed **100 tests across three files**, including 73 Stripe cases and
23 Resend cases. These counts overlap the focused suites below and are not additive.

| Gate                                                      | Result                                                      |
| --------------------------------------------------------- | ----------------------------------------------------------- |
| Worker and edge-handler regressions                       | 32 passed: 21 job cases and 11 edge-handler cases           |
| Live-check, signed-webhook and refund-outcome regressions | 39 passed across four files                                 |
| SQL/RLS/scheduler assertions                              | 154 passed across seven files under ordinary local postgres |
| CLI upgrade/path cases                                    | 5 passed                                                    |
| Documentation generation check                            | 106 sections and 16 components current                      |
| API and adapter type checks                               | Passed                                                      |
| Changed-source lint, formatting and Edge build            | Passed                                                      |

The new behavior was checked against failing baselines: Resend response handling,
sender/retry claim behavior, Stripe runtime and money validation, the total-duration
metric, pending live-check refunds, and recovery after a committed webhook receipt.
The order fixture failure selected an older fully refunded order; its missing new
refund note was correct behavior for that wrong fixture identity.

Run API and SQL tests **sequentially** when they share a database. The scheduler
fixtures intentionally inspect global work; a concurrent API suite can add new events
after the fixtures hide pre-existing work. The isolated SQL run passed unchanged.

All provider adapters in these local runs are fakes. Signed webhook tests exercise
cryptographic verification using synthetic events. No real charge or email is
established by these counts.

## Hosted and branded acceptance

Build compact Edge artifacts from the reviewed clean source with the existing pinned
npm-external recipe. Record the source tree, dependency inputs and artifact/config
hashes, then require the strict verifier to reproduce them. Keep the prior artifacts
and their evidence distinct.

A jobs-only deployment and one empty-worker response establish only that observed
worker path. They do not qualify email delivery, the API/webhook changes, the private
storefront or the intermittent cold-request problem. Complete matching API/webhook
identity checks, current Stripe sandbox acceptance, approved-recipient notification
acceptance and the branded build/checkout flows before production promotion.

## Remaining work

- Persist expected provider-session and amount records for balance links.
- Reconcile pending or ambiguous refunds from authoritative provider state, including
  multi-payment refund allocation. Live-check reconnect must preserve unresolved
  evidence; the current reconnect workflow remains an operator constraint.
- Bound whole-worker outgoing webhook batches and qualify lease/runtime behavior.
- Add quiet-store scheduler wake-ups for reminder-only and cart-recovery-only work.
- Diagnose cold request/DNS delays using correlated hosted evidence; one successful
  request is insufficient to call an intermittent failure resolved.
- Capture a portable transitive Deno dependency lock and complete installer/upgrade,
  storefront return/cancel, authentication, storage and recovery acceptance.

See [Stripe payment validation](stripe-payment-validation.md) and
[live-check outcome safety](stripe-live-check-outcome-safety.md) for the precise
payment and refund boundaries.
