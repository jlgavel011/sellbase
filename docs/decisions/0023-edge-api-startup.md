# ADR 0023: Resolve the API store during Edge module initialization

Status: proposed as an isolated upstream change. The runtime patch and regression tests were previously qualified on the combined fork; this branch has not been retested.

## Context

Creating a Postgres.js client does not establish a connection. The Edge API previously
deferred the first connection and store lookup to its first registered HTTP request.
Hosted phase measurements located a long intermittent wait before the first server
handshake response. The later type-catalog and store queries were quick. Moving the
existing store lookup into module initialization completed promptly in a controlled
comparison. This supports testing a lifecycle correction, without claiming a specific
underlying runtime defect or a guarantee about all cold starts.

The CLI deploys functions before `ensureStore` creates the store. OpenAPI and CORS
requests do not require a store. Treating a missing store as a fatal boot failure would
change installation and diagnostic behavior.

## Decision

The API entrypoint creates its dependencies once, awaits their existing `storeId()`
lookup, then constructs and serves the original app with those same dependencies.
Initialization is best effort: a failed lookup is left uncached, no caught error is
logged, and the existing registered routes retry and retain their normal error behavior.

No new SQL statement, connection option, timeout, heartbeat, dependency, authentication rule,
or business handler is introduced. No schema migration is needed.

## Consequences

- A successful startup lookup makes the store cache and first connection available
  before the HTTP handler is served.
- An uninitialized installation can still serve OpenAPI and CORS after the lookup
  settles. When the store is created, a registered request can resolve it without
  restarting the module.
- During a database outage, static routes can wait for the initial connection attempt
  to fail. They do not bypass the new startup attempt. This is the availability/latency
  tradeoff of awaiting initialization before serving.
- Startup does not create orders, tokens, payment sessions or notifications.
- Jobs and webhooks keep their current startup policy. Jobs reject unauthorized callers
  before SQL; Stripe requests without signatures also avoid store lookup. Their cold
  execution and rejection paths require separate acceptance before changing them.
- Local tests establish ordering, cache reuse and fallback behavior. Hosted acceptance
  must measure total cold invocation latency and separately assess later connections;
  moving a wait into module boot is not sufficient evidence of a fix.

## References

- [Postgres.js connection lifecycle](https://github.com/porsager/postgres/blob/v3.4.9/src/connection.js)
- [Postgres.js lazy query execution](https://github.com/porsager/postgres/blob/v3.4.9/src/query.js)
- [Implementation and validation plan](../plans/edge-api-startup.md)
