# Preserve physical specifications while editing products

## Problem

The admin form loads weight, dimensions and the shipping flag only from the first variant, then writes those values to every variant on save. It always sends `hs_code: null`; the admin API also omits that code from its product response. A title or inventory edit can therefore overwrite variant-specific shipping and customs data.

## Plan

1. Return nullable customs codes in the admin product view. Keep omitted codes compatible: omission on update preserves the stored value, while explicit `null` clears it.
2. Keep each variant's physical specifications in form state and carry them through edit, option regeneration and duplication. Only an explicit change to a shared shipping control applies that field across variants.
3. Add regression coverage for untouched shipping data during title/inventory edits, selective shipping edits, new variants, duplication, null/omitted customs codes and API round trips.
4. Document the behavior in the changelog, a short ADR and the agent-facing catalog guide. Add English/Spanish UI guidance for shared controls.

## Verification

Run the admin/core unit tests, repository typecheck/lint/format and generated-doc checks. Add the database-backed regression to the integration suite, but report it and browser acceptance as unrun if Docker is unavailable. No schema migration or deployment is needed for this code change.

### Results

- Built the CLI and its dependencies, including the static admin and API function bundles.
- Repository unit tests and typechecks passed: 210 unit tests, including 11 admin preservation tests and two additional core contract tests. No unit tests were skipped in the final run.
- Repository lint, formatting, generated documentation, plugin synchronization and `git diff --check` passed.
- Added two database integration regressions for distinct specifications and customs-code omission/replacement/clearing, plus a null-on-creation assertion.
- Not run: database/pgTAP, API integration, browser e2e or clean-install acceptance gates. Docker and a running Supabase test database were unavailable. These remain required gates before release.
