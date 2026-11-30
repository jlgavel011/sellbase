# Integrated launch-readiness qualification

## Scope

Qualify the combined owner-invitation, physical-variant preservation and checkout-reservation fixes on an integration branch. Keep each focused source branch independently reviewable. This work does not deploy the store or change a downstream application's dependency pin.

## Inputs

- Upstream base: `aad0c2dd4a9740a4daecf006cee16e388af9df7f`.
- Hosted owner invitations: `862913ddd3d1a4da57a5cacdd0fa8d6ca23d48e2`.
- Physical variant preservation: `a6a725991bba4af77fc982ebe25291005c1b10eb`.
- Checkout reservation lifecycle: `1d0a3c2cbc8db31646981c1887438c80e4f27f1e` (reviewed before integration).

## Plan

1. Merge each focused branch with a merge commit and preserve both authored changelog entries and upgrade instructions when resolving conflicts.
2. Regenerate derived documentation and synchronize bundled skills from their source files.
3. Install with the repository's pinned pnpm 10.34.5 and frozen lockfile.
4. Build the combined source before running all unit tests, so packaged-asset tests are exercised. Run repository typechecks, lint, formatting, generated-doc and plugin checks.
5. Record exact results and any unrun database, integration, browser or acceptance gates. Keep infrastructure credentials and shop-specific configuration out of this repository.

## Qualification status

All three reviewed fixes were merged with `--no-ff`. Conflicts were limited to the combined changelog and generated documentation; source changes merged without conflicts. The final corpus contains 106 documentation sections, and the three focused branch tips remain unchanged.

The following gates passed against the combined source at merge commit `2e26704`:

| Gate                                               | Result                                                                                                                                   |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Frozen install with pnpm 10.34.5                   | Passed; no lockfile or dependency changes.                                                                                               |
| Full repository production build                   | Passed: 9 build tasks, including the playground, static admin, CLI assets and all API function bundles.                                  |
| Repository unit tests and typechecks               | Passed: 27 tasks; **258 unit tests, zero skips**.                                                                                        |
| Adapter/core/admin/CLI unit coverage               | 40 adapter tests, 137 core tests, 11 admin tests and 31 CLI tests passed; the remaining packages contribute 39 passing tests.            |
| Repository ESLint and Prettier checks              | Passed.                                                                                                                                  |
| Generated documentation and plugin synchronization | Passed.                                                                                                                                  |
| `git diff --check`                                 | Passed.                                                                                                                                  |
| Packaging and ancestry checks                      | CLI assets include migration `0010`; CLI help exposes `--admin-url`; all three reviewed commits are ancestors of the integration branch. |

The full build ran before unit tests so the three CLI starter-template tests exercised their generated assets instead of being skipped.

### Remaining runtime gates

The following gates were **not run on the integration branch**. Docker and a running Supabase test database are unavailable; the isolated checkout branch's database preflight also reported connection refused at `127.0.0.1:54322`.

- Database/pgTAP tests, including the 19 new reservation-lifecycle assertions.
- API integration tests, including the 10 checkout-lifecycle tests and two new physical-specification regressions.
- Browser e2e and clean-install/upgrade acceptance tests.
- Real hosted owner-invitation/SMTP verification and Stripe test-mode checkout/webhook verification.

This qualifies the combined source for build, type and unit/static checks. Migration execution, database invariants and end-to-end payment behavior still require the runtime gates before deployment. The work performed here did not push or deploy source, send invitations, or update any downstream application's pin.

### Reproduce the passing checks

```bash
npm exec --yes --package=pnpm@10.34.5 -- pnpm install --frozen-lockfile
node_modules/.bin/tsc -p packages/core/tsconfig.build.json
node scripts/build-docs.mjs
node scripts/sync-plugin.mjs
npm exec --yes --package=pnpm@10.34.5 -- pnpm exec turbo run build
npm exec --yes --package=pnpm@10.34.5 -- pnpm exec turbo run test typecheck
node_modules/.bin/eslint . --max-warnings=0
node_modules/.bin/prettier --check .
node scripts/build-docs.mjs --check
node scripts/sync-plugin.mjs --check
git diff --check
```
