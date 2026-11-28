# 0015 — Explicit admin URLs for hosted owner invitations

Status: accepted

## Context

`sellbase init` sent every hosted owner invitation toward `http://localhost:3000/admin`, and put `redirect_to` in the JSON body instead of the Auth request query. Production sites, static admins at `/admin/` and sites mounted under a path need their own exact destination. The installer cannot discover a frontend origin from a Supabase project URL.

## Decision

- Add `--admin-url` for the complete admin route. Require it only when `--owner-email` sends a hosted invitation. Validate before writing files or applying backend changes.
- Accept HTTPS destinations and explicit HTTP loopback URLs for development. Reject credentials, queries, fragments and wildcards. Preserve the path and trailing slash; do not append `/admin` or infer a hostname or development-server port.
- Keep local setup unchanged: create a password-based owner without sending email. No admin URL is required for that flow or for an installation that does not invite a hosted owner.
- Send `redirect_to` as an encoded request query parameter, matching [Supabase's admin client](https://github.com/supabase/auth-js/blob/master/src/lib/fetch.ts).
- Ask the operator to add the exact destination to Supabase Auth's redirect allowlist and configure the production Site URL. The installer does not mutate Auth project settings; its service-role credential does not provide Management API configuration access.

## Consequences

Hosted setup commands that include `--owner-email` must now also include `--admin-url`. Missing or invalid values fail early with the next action. The CLI cannot verify the allowlist or delivery of the email, so a hosted invitation smoke test remains a deployment check. This option configures only the invitation destination, not checkout settings or Supabase's Site URL.

Supabase CLI v3 configuration and target compatibility is a separate change, recorded in the [implementation plan](../plans/production-owner-invites.md).
