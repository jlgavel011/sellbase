# Notifications query states

## Problem

Notifications treats an integrations response that has not arrived as a disconnected provider. A failed read has the same misleading appearance, hides the error, and still permits a test-email submission.

## Scope

1. Show a checking state until the first integrations response arrives. Show an unknown state and a retry action when the read fails.
2. Show disconnected only after a successful response establishes it. Retain the last known provider data during a background refresh and label a failed refresh explicitly.
3. Block provider changes and test submissions while status is unknown or a refresh has failed, including form-submit guards. Preserve the existing log-only test behavior for a successfully loaded disconnected provider.
4. Add English and Spanish copy and real React Query lifecycle regressions using the existing repository Testing Library/jsdom versions.

This change does not alter sender resolution, API contracts, provider behavior, SDK timeouts, or backend latency handling. It can merge independently of the sender metadata correction.

## Validation

Exercise pending-to-connected, failed-read-to-retry, successful disconnected, background refresh, and failed refresh states through the rendered Notifications page. Use deferred query results and mocked provider mutations; send no real email. Run the affected package checks, lint, formatting, and generated-doc consistency checks, and report any broader gates not run.

Completed locally:

- Eight lifecycle regressions passed using a real QueryClient, React rendering, and DOM events. Initial loading, failed reads, retries, and successful disconnection cover both supported languages; background refresh tests cover retained data and mutation guards.
- Repository unit suites passed: 202 tests, with three existing CLI cases skipped. The eight new regressions are included in that total.
- Full typecheck, lint, formatting, generated-doc consistency, whitespace, and private-context checks passed.
- Frozen installation accepted the two new admin test-tool references. They reuse existing workspace versions and lock snapshots; no resolved package versions changed.

The database, full API integration, browser acceptance, and hosted-provider suites were not run for this UI change. Query results and provider mutations are mocked at the SDK boundary; the query lifecycle and rendered controls are real. No API, SDK, or backend runtime source changed, and no email was sent.
