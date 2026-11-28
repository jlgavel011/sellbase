# Canonical admin magic-link redirect

## Problem

The login screen sends its current browser URL to Supabase as the magic-link
redirect. Signing in from `/admin`, a nested admin page, or a URL with query or
fragment state therefore needs additional allowed redirects instead of the one
configured admin landing URL.

## Change

Use the existing admin router to resolve its root URL. Remove the hash-router
fragment so both React path routing and the static admin return to the admin
document. Keep `shouldCreateUser: false` and all invitation/session behavior.

## Verification

- Check the OTP request from the admin root, a nested path with query/fragment
  state, and the static hash router; each must request the exact admin landing
  URL and must not enable user creation.
- Intercept the OTP request in Playwright so the regression never sends email
  or creates an Auth user.
- Run admin unit tests, typechecks and production build. Browser regression and
  the existing database/API/installation release gates remain required before
  an upstream PR; do not claim they pass from the build alone.

## Recorded checks

On 2026-11-28, with Node 24.22.3 and pnpm 10.34.5, the identical runtime change
was checked on integration base `0a9743651340b2e4f701e6abf946a1b9803678bc`:

- Core, SDK, React hooks and admin production builds passed, including the static
  admin bundle.
- Admin and playground typechecks passed; all 11 existing admin unit tests
  passed.
- ESLint on the changed TypeScript, Prettier on the changed files, and
  `git diff --check` passed.
- Playwright listed all three new regression cases successfully. Browser
  execution was intentionally left pending; no email was sent or user created.

This focused branch carries only the magic-link fix onto upstream base
`aad0c2dd4a9740a4daecf006cee16e388af9df7f`. The 11 admin unit tests above belong to
the combined integration branch; they are not part of this standalone change.
