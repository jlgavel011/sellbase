# Integrated launch-readiness qualification

## Scope

Qualify the combined owner-invitation, physical-variant preservation and checkout-reservation fixes on an integration branch. Keep each focused source branch independently reviewable. This work does not deploy the store or change a downstream application's dependency pin.

## Inputs

- Upstream base: `aad0c2dd4a9740a4daecf006cee16e388af9df7f`.
- Hosted owner invitations: `862913ddd3d1a4da57a5cacdd0fa8d6ca23d48e2`.
- Physical variant preservation: `a6a725991bba4af77fc982ebe25291005c1b10eb`.
- Checkout reservation lifecycle: awaiting the reviewed commit before merging.

## Plan

1. Merge each focused branch with a merge commit and preserve both authored changelog entries and upgrade instructions when resolving conflicts.
2. Regenerate derived documentation and synchronize bundled skills from their source files.
3. Install with the repository's pinned pnpm 10.34.5 and frozen lockfile.
4. Build the combined source before running all unit tests, so packaged-asset tests are exercised. Run repository typechecks, lint, formatting, generated-doc and plugin checks.
5. Record exact results and any unrun database, integration, browser or acceptance gates. Keep infrastructure credentials and shop-specific configuration out of this repository.

## Qualification status

The invitation and physical fixes are merged. Combined qualification will start after the reviewed checkout commit is merged. Database-backed gates require a running Supabase test environment; Docker is unavailable in this environment.
