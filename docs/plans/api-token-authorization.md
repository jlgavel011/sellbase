# API token authorization through hosted gateways

## Problem

Hosted Supabase gateways recognize `Bearer sb_...` as a Supabase API key before
Sellbase runs. Sellbase's existing `sb_live_...` tokens therefore receive a
platform-level 401 even with the function's JWT check disabled.

## Change

1. Send existing API tokens as `Authorization: Sellbase sb_live_...`; continue
   using `Bearer` for staff session JWTs. Preserve token values, hashes, scopes,
   expiry, revocation, and the existing database schema.
2. Accept the dedicated scheme only for Sellbase API tokens. Preserve legacy
   Bearer API tokens for callers reaching the API without the gateway conflict.
3. Update the SDK, direct first-party callers, OpenAPI alternatives, generated
   agent documentation, and upgrade instructions together.

## Validation

- Establish a red baseline for the new parser, SDK transport, and OpenAPI tests.
- Verify custom-scheme tokens, legacy Bearer tokens, staff JWTs, invalid and
  foreign tokens, expired/revoked tokens, and scope denial against the local DB.
- Run core/SDK tests, the API integration suite, relevant type/lint checks, and
  regenerate/check agent documentation.
- After source qualification, verify the hosted function with an expiring,
  zero-scope token using the dedicated scheme. Record only response and fixture
  metadata, then remove or revoke that exact fixture.

Public gateway sentinel checks establish transport behavior only. They do not
prove application authentication, database health, or provider readiness.
