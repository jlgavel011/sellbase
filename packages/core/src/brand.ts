/**
 * Single source of the product name (SPEC §19.1). Code reads names from here; the
 * remaining literal occurrences (npm scope `@sellbase/*`, Postgres schema `sellbase`
 * in SQL, env var prefixes) are renamed with a repo-wide search-and-replace.
 */
export const BRAND = {
  name: 'Sellbase',
  slug: 'sellbase',
  npmScope: '@sellbase',
  dbSchema: 'sellbase',
  envPrefix: 'SELLBASE_',
  /** Agent/API tokens look like `sb_live_…`; only the hash is stored. */
  tokenPrefix: 'sb_live_',
  cli: 'sellbase',
  /** GitHub repository (owner/name): issues, feedback from agents, docs links. */
  repo: 'jlgavel011/sellbase',
} as const;

/** Avoids Supabase's reserved `Bearer sb_...` API-key namespace without rotating tokens. */
export const API_TOKEN_AUTH_SCHEME = 'Sellbase';
