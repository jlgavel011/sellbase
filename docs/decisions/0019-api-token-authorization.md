# 0019 — Separate the API-token authorization scheme

## Context

Sellbase API tokens use the `sb_live_` prefix and are stored as SHA-256 hashes.
Supabase gateways also recognize the broader `sb_` namespace when it appears in
a Bearer credential. They can reject an application token as an invalid Supabase
API key before the function runs, even with `verify_jwt = false`. A different
project API key alongside that Bearer credential does not resolve the conflict.

Supabase documents the distinction in its [Edge Functions gateway behavior](https://supabase.com/docs/guides/self-hosting/self-hosted-envoy#edge-functions)
and [authorization-header reference](https://supabase.com/docs/guides/functions/auth-headers).
Public endpoint checks can establish this transport behavior without credentials;
an authenticated endpoint check is still required after deploying the API change.

## Decision

- Send API tokens as `Authorization: Sellbase sb_live_…`.
- Keep `Authorization: Bearer <staff session JWT>` for Supabase Auth sessions.
- Accept the dedicated scheme only for exact `sb_live_` API-token prefixes. Do
  not interpret a JWT sent under that scheme as a user session.
- Retain legacy Bearer API-token support in the API for existing direct/local
  callers. Hosted clients must use the dedicated scheme.
- Keep the credential in the existing `Authorization` header. No new custom
  header, query-string credential, CORS allowance, or automatic retry is added.

The API performs the same token hash lookup, store isolation, expiration,
revocation, scope checks, and last-used update for either supported API-token
transport. Existing tokens require neither a database migration nor rotation.

The SDK selects the scheme for each resolved credential, so CLI, MCP, and admin
clients share the behavior. Direct first-party callers and generated docs use
the same scheme. OpenAPI describes staff Bearer authentication and an API-key
security scheme on `Authorization` as alternatives; the API-key value includes
the full `Sellbase ` prefix because generic tooling does not prepend it.

## Upgrade and validation

Deploy the API first, then update SDK/CLI/MCP clients and restart agents. A new
client cannot use the dedicated scheme against an older API. Existing stored
credentials remain unchanged; never copy them into issues, logs, or source.

Regression tests cover both transports, JWT sessions, invalid/foreign tokens,
expiry/revocation, zero-scope reads, scope denial, per-request SDK credential
selection, the gateway-prefix conflict, and the OpenAPI alternatives. A hosted
authenticated doctor check verifies the deployment separately. Provider sends
and payment operations are outside this validation.
