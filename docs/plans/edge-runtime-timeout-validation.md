# Validate schema 0013 and scheduler timeout

Migration 0013 raises the jobs request timeout to 120000 ms. Its merged source left two pgTAP expectations and the API doctor schema target at their prior values. A fresh, separate local database replay through 0013 reproduced both timeout assertion failures and the doctor false failure.

## Correction

- Update the existing scheduler and notification wake-up assertions to 120000 ms, retaining their URL and authorization checks.
- Advance the API expected schema and the existing doctor assertion to 0013.
- Preserve the published migration and worker behavior.

## Validation

- Replay the complete migration chain on a separate local Supabase database.
- Preserve the failing baseline, then run all seven pgTAP files (154 assertions) against the corrected candidate.
- Run the API suite against that same 0013 database, including doctor, worker leases, and entry-point authorization.
- Review the source diff, formatting, lint, and types before merging.

The schema target is compiled into the API. This correction requires a reviewed backend artifact before hosted doctor acceptance; a migration-only pin advance is insufficient.
