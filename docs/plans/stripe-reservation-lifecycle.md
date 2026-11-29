# Provider-confirmed checkout expiry

## Goal

Keep inventory and booking holds until Stripe confirms the Checkout Session cannot accept payment. Preserve the existing 15-minute inventory target, 35-minute booking target, manual order behavior, and deposit/balance amounts.

## Plan

1. Add a narrow adapter operation that retrieves/explicitly expires a provider session and reports the verified state. A completed session retains its hold for the payment webhook; network errors never count as expiry.
2. Add migration `0010` with provider state and release guards. Both direct SQL cron and API jobs must obey the guard; existing open Stripe sessions start unconfirmed. Protect the independent booking TTL cleanup as well.
3. Reconcile due Stripe sessions in jobs; record verified terminal webhook states atomically with release. Keep unknown create outcomes reserved until a verified event or operator reconciliation resolves them.
4. Add adapter, API integration and pgTAP regressions for overselling, duplicate/delayed events, provider races/errors, bookings and non-Stripe cleanup. Update the upgrade acceptance fixture and bilingual deployment notes.
5. Run focused local tests and static checks. Full Supabase database, integration, browser and clean-install gates remain required when Docker/Supabase are available; do not claim those passed in this environment.

## Boundary

This change does not replace payment webhooks with polling, auto-refund paid orders, add deferred payment methods, change order totals, or rewrite the existing legacy late-payment recovery path. Unknown provider outcomes prioritize retaining scarce stock; reconciliation notes explain the operational recovery path.

## Local validation

Implementation and independent review are complete locally. Reconciliation runs after fulfillment/notifications, with a five-second provider-operation deadline and a shared ten-second cancellation budget.

| Gate                                            | Result                                                                                                                                       |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Pinned pnpm 10.34.5 install                     | Passed with the frozen lockfile. No dependency or lockfile changes.                                                                          |
| Repository lint                                 | Passed.                                                                                                                                      |
| Repository typecheck/build dependencies         | Passed: 18 tasks.                                                                                                                            |
| Repository unit suite                           | Passed: 219 tests; 3 existing CLI template tests skipped because their generated assets are absent.                                          |
| Focused Stripe adapter suite                    | Passed: 36 tests, including expiry races, ambiguous failures, completed/unpaid states, zero-amount sessions and cancellation deadlines.      |
| Generated docs freshness and full formatting    | Passed.                                                                                                                                      |
| pgTAP                                           | Blocked: local Supabase refused the connection at `127.0.0.1:54322`; Docker is unavailable. The new file has 19 assertions.                  |
| Focused API integration preflight               | Blocked at fixture creation by the same refused local database connection; no behavior assertions ran. The new lifecycle suite has 10 tests. |
| Playwright and clean-install/upgrade acceptance | Not run; they require the unavailable local Supabase stack.                                                                                  |

Before deployment or an upstream merge, run the complete database, integration, browser and clean-install/upgrade acceptance gates against a real local Supabase stack, then verify the Stripe lifecycle in test mode. A local commit is not evidence that those gates passed. Existing stores must reconcile locally expired historical sessions before accepting new checkouts. Unknown creation outcomes without a provider ID intentionally keep stock until a verified webhook or operator reconciliation resolves them.
