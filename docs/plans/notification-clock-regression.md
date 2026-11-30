# Initial notification delivery after a database clock regression

1. Preserve the booking failure metadata before re-running its worker.
2. Reproduce an immediately queued, unattempted notification whose enqueue timestamps are ahead of current database time without changing the database or host clock.
3. Keep immediate first delivery eligible in the worker scan, atomic claim and scheduler wake-up. Continue to honor explicit future schedules, retry backoff, active leases, retry limits and store boundaries.
4. Strengthen booking test payment/worker assertions without relaxing email or calendar content checks.
5. Run the deterministic regression red before implementation, then the complete API and database suites and static checks.

The recorded fixture has a rendered confirmation in the outbox, zero delivery attempts, no error and no lease. Later sequential events have earlier database timestamps. This supports a clock-regression eligibility failure; it does not identify the host, Docker, VM or database clock-adjustment mechanism.

No schema change is needed for worker eligibility. Scheduler parity requires a new versioned replacement of invoke_jobs; never edit migrations 0012 or 0013.
