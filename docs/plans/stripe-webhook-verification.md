# Stripe webhook verification

Replace the adapter's hand-written signature parser, HMAC and comparison with the
official Stripe SDK's asynchronous webhook verifier. Keep the existing REST
transport, `2024-06-20` payment API version, Checkout totals and reservation
lifecycle unchanged.

1. Pin `stripe` to an exact version that exports a Deno/worker entry point, and use
   its public `constructEventAsync` API with `createSubtleCryptoProvider`.
2. Verify the unmodified request body before mapping any event. Retain the
   five-minute timestamp tolerance and the injectable receive clock.
3. Use Stripe's supported signing helper for adapter contract tests and route
   integration tests: valid payloads, changed bytes, stale signatures, rotated
   secrets/multiple signatures, and duplicate delivery.
4. Run adapter tests and type checking, build the Edge bundles, inspect their
   runtime imports, and run the signed route tests on an isolated local database
   where available. These tests use synthetic keys and events, never Stripe API
   requests or payment transactions.

The official SDK supports Deno/worker exports and Supabase documents
`constructEventAsync` with a SubtleCrypto provider. SDK introduction must not
silently change the API version or add network calls to signature verification.

## Implementation and local evidence

- `stripe@23.2.0` is pinned in the adapter and as an API test dependency. Its only
  optional peer dependency is the already installed Node type package; it adds no
  transitive runtime packages.
- The verifier uses the public static API with Web Crypto. No Stripe client is
  instantiated, so the SDK's default payment API version is never used.
- The receive clock remains injectable and the tolerance remains 300 seconds.
  The SDK checks signature age; unlike the previous custom check, it accepts a
  correctly signed timestamp ahead of the receiver. This behavior is explicit in
  the tests and changelog. The public signature helper also rejects invalid JSON.
- Adapter suite: 22 passed. Signed route and existing payment-outcome suites: 13
  passed against disposable PostgreSQL 17.12 with Supabase service facades. These
  checks use real signatures, order SQL and inventory reservations; they do not
  qualify hosted Auth, Vault, jobs, or actual Stripe event delivery.
- All three upstream Edge bundles build with the SDK's worker export and no added
  Node built-in imports. In an unminified comparison, the SDK adds approximately
  752 KB raw / 88 KB gzip to each bundle. Deployments that externalize npm packages
  must add an exact `npm:stripe@23.2.0` dependency to their pin set.
- A worker adapter bundle passed six checks under Deno 2.9.6 with network
  permission denied: valid UTF-8 body, payment mapping, changed body, stale
  signature, wrong secret, and multiple signatures. This is a local runtime check,
  not hosted Supabase qualification or a Stripe test purchase.

References:

- <https://github.com/stripe/stripe-node#usage-with-deno>
- <https://github.com/stripe/stripe-node#webhook-signing>
- <https://supabase.com/docs/guides/functions/examples/stripe-webhooks>
- <https://docs.stripe.com/webhooks>
