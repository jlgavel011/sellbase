# 0016 — Preserve physical specifications per variant

Status: accepted

## Context

SPEC §5.2 stores physical specifications per variant. The admin editor instead copied the first variant's weight, dimensions and shipping flag to all variants and sent a null customs code on every save. The admin response also omitted `hs_code`, so the editor and agents could not round-trip that field.

## Decision

- Retain each variant's physical specifications in form state. Existing variants keep them when options change or the product is duplicated; new option combinations copy the template variant's specifications.
- Keep the current shared weight and shipping controls. Compare their final values with the loaded form: changing weight applies only weight to all variants, and changing the shipping flag applies only that flag. Dimensions and customs codes remain attached to each variant. Explain the shared controls in English and Spanish.
- Include nullable `hs_code` in the admin API response. Make it optional in the response contract for compatibility with older responses.
- Preserve omission in the physical input schema. On insert an omitted code is null; on update an omitted code retains the stored code. A string replaces it and explicit null clears it. Resolve this atomically in the existing `ON CONFLICT` update rather than reading the previous value in a separate query.

## Consequences

Title, price and inventory edits no longer homogenize physical specifications. The admin still does not expose per-variant dimension or customs-code controls; agents can edit those through `product_upsert`. Deploy the admin and API together to get both the editor preservation and customs-code read/update behavior. There is no database schema change.

Regression tests cover the actual form-to-request conversion, variant regeneration, duplication, response contracts and nullable/omitted codes. Database integration tests cover the SQL read/update path; they require a running Supabase test database.

Reference: [PostgreSQL INSERT / ON CONFLICT](https://www.postgresql.org/docs/current/sql-insert.html).
