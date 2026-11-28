# Notification sender display

## Problem

Notifications reconstructs the sender from store fields in the browser. The sending runtime may override that value with `SELLBASE_EMAIL_FROM`, so the displayed sender can disagree with delivered email.

## Scope

1. Share the existing server sender resolver between notification delivery and a new optional dependency method.
2. Add optional, nullable `notification_sender` metadata to the existing protected `GET /integrations` response. Do not construct a provider adapter or read provider secrets for this metadata.
3. Display that value in Notifications. Older servers and custom runtimes without the metadata show an unknown/server-configured message in both supported UI languages.
4. Test resolver precedence, actual adapter input, protected API response and authorization, secret isolation, and older-server UI compatibility. Regenerate contract documentation.

No endpoint, database migration, provider behavior, sending action, or sample-email localization change is included.

## Validation

Run focused API and admin regressions, affected package type checks, lint, formatting, generated-doc checks, and the existing unit suites. Record any broader integration or browser checks not run; no hosted credentials or real email delivery are needed.

Completed locally:

- Focused API regressions: 11 tests passed across the HTTP boundary and Edge sender resolver.
- Admin regressions: 6 tests passed across English/Spanish and current/older server responses.
- Repository unit suites: 200 tests passed; 3 existing CLI integration cases were skipped.
- Full typecheck, lint, formatting, generated-doc checks, and whitespace checks passed.

The database, full API integration, browser, and acceptance suites were not run for this branch. The change has no schema or authorization-policy changes. The provider transport regression uses a mocked fetch and sends no real email.
