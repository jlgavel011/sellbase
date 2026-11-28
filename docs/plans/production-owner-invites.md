# Production owner invitations

## Goal

Make `sellbase init` send hosted owners to the configured admin, while keeping local password-based setup unchanged.

## Plan

1. Add `--admin-url` for the exact admin route; validate it before any installer writes or hosted changes. Require it when inviting a hosted owner, with HTTPS except explicit loopback URLs for development.
2. Send the redirect through Supabase Auth's supported `redirect_to` query parameter.
3. Cover URL validation, local setup, installer preflight and the outgoing invitation request with regression tests.
4. Update the deploy guides, installed agent instructions, generated MCP docs and changelog.

## Scope and follow-up

This changes no database schema and does not change local owner credentials. Supabase CLI v3 compatibility needs a separate change: JSON/JSONC configuration support, explicit remote targets and hosted confirmation handling across both `init` and `upgrade`. Until that is implemented, use a tested CLI v2 release through `--supabase-cli` with `supabase/config.toml`. Do not describe CLI v3 as supported by this fix.

## Verification

Run the CLI regression tests, typecheck, lint, generated-doc checks and formatting checks. Database, integration and browser acceptance gates require Docker and a running Supabase stack; if unavailable, report those gates as unrun.

### Results

- CLI package and dependencies built successfully with the repository's pinned pnpm 10.34.5.
- Repository unit tests and typechecks passed (`turbo run test typecheck`): 220 unit tests, including 23 new invitation regressions. CLI tests cover early validation without filesystem changes, exact redirect serialization and the unchanged local owner request.
- Repository lint, formatting, generated docs, plugin sync and `git diff --check` passed.
- CLI `init --help` exposes `--admin-url`. Supabase CLI 2.118.0 `--version` and `db push --help` were checked; no hosted CLI command was executed.
- Not run: database, integration, browser acceptance or a real hosted invitation/email smoke test. Docker and a configured hosted test project were unavailable. These remain release/deployment gates.

## Sources

- [Supabase Auth redirect URLs](https://supabase.com/docs/guides/auth/redirect-urls)
- [Auth admin invitation implementation](https://github.com/supabase/auth-js/blob/master/src/GoTrueAdminApi.ts)
- [Auth request serialization](https://github.com/supabase/auth-js/blob/master/src/lib/fetch.ts)
- [Supabase CLI v3 target and confirmation changes](https://supabase.com/changelog/supabase-cli-v3)
- [Supabase CLI JSONC configuration change](https://supabase.com/changelog/supabase-cli-config-jsonc-default)
