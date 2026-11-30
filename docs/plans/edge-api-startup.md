# Edge API database startup

Status: proposed as an isolated upstream change. The runtime patch and regression tests were previously qualified on the combined fork; this branch has not been retested.

## Problem

The Edge API constructs its database client at module scope, but the first registered request opens its connection lazily. Hosted diagnostics located an intermittent long wait before the first PostgreSQL handshake response; the subsequent type and store queries completed quickly. Awaiting the existing store lookup during module initialization completed promptly in a controlled comparison. This identifies a useful lifecycle correction without establishing an underlying runtime defect.

## Implementation

1. Create the existing API dependencies once.
2. Await their existing `storeId()` lookup before constructing and serving the API.
3. If the lookup fails, continue serving without logging the caught error. The normal route retries the uncached lookup and retains its current error response.
4. Keep all connection settings, queries, imports, authentication and business handlers unchanged. Limit this change to `sellbase-api`.

The installer deploys functions before it creates the store. Initialization must therefore remain best effort. OpenAPI and CORS responses remain available once the startup attempt settles, including for an uninitialized store. They can wait for the initial connection timeout during a database outage; this is an explicit tradeoff of moving initialization before serving.

## Validation

- Exercise the actual Edge entrypoint with a deferred database result: no HTTP handler is served while initialization is pending, and the same dependencies/cache serve the first anonymous request afterward.
- Simulate a missing store, then create it through the fixture: OpenAPI and CORS remain available, and the next registered request retries store resolution without restarting the module.
- Simulate a startup connection error containing synthetic sensitive text: no raw initialization error is logged; a later request can retry and retain the existing authentication result.
- Compare cold hosted invocations using the uninstrumented artifact, including total latency rather than only handler duration. Separately assess pool expansion and fresh connections. Unit tests cannot establish the runtime latency improvement.
- Run the repository's API/build/type/lint/docs gates required for the changed paths. No schema or provider mutation is introduced.

## Scope

Jobs authenticate before database access. Stripe requests without a signature are rejected before store lookup. Changing those workers' startup policy requires their own acceptance evidence; they are not silently included in this API correction.

## Prior fork qualification

The runtime entrypoint and three startup regression tests are carried unchanged from [fork commit c0ceeef](https://github.com/burdettadam/sellbase/commit/c0ceeef26fec06d1e35a594adf4128945563cfc7), merged through [fork PR #13](https://github.com/burdettadam/sellbase/pull/13). This isolated upstream branch has not been retested. The results below describe the combined fork and must not be read as validation of this branch.

On that fork, the three startup regressions fail against the prior entrypoint and pass with the change. The qualified run passes 310 API tests across 29 files, 333 unit tests (three existing CLI skips), 171 database assertions, and type, lint, documentation, formatting and API-build checks on Node 24.22.3. An initial webhook retry test failure and its dependent fixture failure were retained; the unchanged focused pair and full rerun passed. The initiating skipped retry was not diagnosed.

Three fresh QA control executions without timing or driver instrumentation completed in 2.206, 1.952 and 2.225 seconds. After the combined fork's actual API artifact was deployed, two fresh-worker requests completed in 2.199 and 1.284 seconds of Edge execution time. These bounded observations support the initialization order, compared with the earlier roughly 75-second stall; they do not establish the underlying runtime cause or guarantee all cold starts.

Browser E2E was not rerun for that qualification. Pool expansion, later reconnection, jobs and webhook startup remain outside these results.
