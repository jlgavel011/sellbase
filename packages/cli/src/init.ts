import { BRAND } from '@sellbase/core';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addComponents } from './add.js';
import { resolveAdminUrl } from './admin-url.js';
import { readManifest, trackFiles, writeManifest } from './manifest.js';
import { seed } from './seed.js';
import { VERSION } from './version.js';
import { printDoctor } from './doctor.js';
import {
  apiUrlFor,
  createToken,
  detectProject,
  ensureStore,
  createLocalOwner,
  inviteOwner,
  resolveSupabase,
  withDb,
  type ProjectInfo,
  type SupabaseConnection,
} from './project.js';
import {
  assetsDir,
  bold,
  ensureGitignore,
  log,
  readJson,
  run,
  upsertEnvFile,
  writeIfMissing,
} from './util.js';

export interface InitOptions {
  yes: boolean;
  storeName: string;
  currency: string;
  country: string;
  locale: string;
  ownerEmail?: string;
  /** Exact frontend admin URL used by hosted owner invitations. */
  adminUrl?: string;
  supabaseUrl?: string;
  anonKey?: string;
  serviceRoleKey?: string;
  dbUrl?: string;
  supabaseCli: string;
  skipMigrations: boolean;
  skipInstall: boolean;
  /** Folder with Sellbase package tarballs to install instead of the npm registry. */
  packagesFrom?: string;
  /** Example catalog to load after installing (`sellbase seed`). */
  seed?: string;
}

export const FUNCTIONS = ['sellbase-api', 'sellbase-webhooks', 'sellbase-jobs'] as const;

export async function copyBackendFiles(cwd: string) {
  const migrations = join(cwd, 'supabase/migrations');
  await mkdir(migrations, { recursive: true });
  const files = (await readdir(join(assetsDir, 'migrations'))).filter((f) => f.endsWith('.sql'));
  for (const file of files) await cp(join(assetsDir, 'migrations', file), join(migrations, file));
  for (const fn of FUNCTIONS) {
    await mkdir(join(cwd, 'supabase/functions', fn), { recursive: true });
    await cp(
      join(assetsDir, 'functions', fn, 'index.js'),
      join(cwd, 'supabase/functions', fn, 'index.js'),
    );
  }
  const manifest = await readManifest(cwd);
  await writeManifest(cwd, {
    ...manifest,
    version: VERSION,
    migrations: [...new Set([...manifest.migrations, ...files])].sort(),
    functions: [...FUNCTIONS],
  });
  return files.length;
}

/** Registers the functions in supabase/config.toml; returns true if the file changed. */
async function configureFunctions(cwd: string, conn: SupabaseConnection): Promise<boolean> {
  const path = join(cwd, 'supabase/config.toml');
  let toml = await readFile(path, 'utf8');
  const before = toml;
  for (const fn of FUNCTIONS) {
    if (!toml.includes(`[functions.${fn}]`)) {
      toml += `\n# Sellbase: authenticates on its own (sessions, sb_live_ tokens, signed webhooks).\n[functions.${fn}]\nverify_jwt = false\nentrypoint = "./functions/${fn}/index.js"\n`;
    }
  }
  if (conn.local) {
    // Local stack only: a DB host alias Deno can resolve, the address buyers can reach, and
    // webhooks to your own machine (host.docker.internal). Hosted projects get none of these.
    const secrets = {
      SELLBASE_DB_HOST: 'db.supabase.internal',
      SELLBASE_PUBLIC_URL: conn.apiUrl,
      SELLBASE_WEBHOOKS_ALLOW_PRIVATE: 'true',
    };
    if (!/^\[edge_runtime\.secrets\]/m.test(toml)) toml += '\n[edge_runtime.secrets]\n';
    for (const [key, value] of Object.entries(secrets)) {
      if (!new RegExp(`^${key}\\s*=`, 'm').test(toml)) {
        toml = toml.replace(
          /^\[edge_runtime\.secrets\]\s*$/m,
          `[edge_runtime.secrets]\n${key} = "${value}"`,
        );
      }
    }
  }
  if (toml !== before) await writeFile(path, toml);
  return toml !== before;
}

export async function applyBackend(
  cwd: string,
  conn: SupabaseConnection,
  options: { supabaseCli: string },
  configChanged: boolean,
) {
  const [cmd, ...base] = options.supabaseCli.split(' ');
  const supabase = (args: string[]) => run(cmd ?? 'npx', [...base, ...args], { cwd });
  if (conn.local) {
    await supabase(['migration', 'up', '--include-all', '--local']);
    if (configChanged) {
      log.info('Restarting the local Supabase stack to load the Sellbase functions…');
      await supabase(['stop']);
      await supabase(['start']);
    }
  } else {
    await supabase(['db', 'push', '--include-all']);
    await supabase(['functions', 'deploy', ...FUNCTIONS, '--no-verify-jwt']);
  }
}

export async function installPackages(
  cwd: string,
  project: ProjectInfo,
  options: { packagesFrom?: string | undefined },
) {
  let deps = ['@sellbase/react', '@sellbase/admin'];
  let devDeps = ['sellbase'];
  if (options.packagesFrom) {
    const dir = resolve(options.packagesFrom);
    const tarballs = (await readdir(dir))
      .filter((f) => f.endsWith('.tgz'))
      .map((f) => join(dir, f));
    deps = tarballs;
    devDeps = [];
  }
  const pm = project.packageManager;
  const add = pm === 'npm' ? ['install'] : ['add'];
  await run(pm, [...add, ...deps], { cwd });
  if (devDeps.length)
    await run(pm, [...add, pm === 'npm' ? '--save-dev' : '-D', ...devDeps], { cwd });
}

/** Writes or refreshes the managed Sellbase section of a markdown file (CLAUDE.md, AGENTS.md). */
async function upsertManagedSection(path: string, section: string) {
  const current = existsSync(path) ? await readFile(path, 'utf8') : '';
  const managed = /<!-- sellbase:start[\s\S]*?<!-- sellbase:end -->\n?/;
  await writeFile(
    path,
    managed.test(current)
      ? current.replace(managed, section)
      : `${current}${current ? '\n' : ''}${section}`,
  );
}

/** Adds the sellbase server to an MCP client config, keeping the other servers. */
/**
 * How agents start the MCP server. From npm: `npx sellbase mcp`. From a local checkout of
 * Sellbase (not published yet, or developing it): this very CLI file with node, because
 * `npx sellbase` would look the name up on the npm registry.
 */
export function mcpCommand(cliFile = fileURLToPath(new URL('./cli.js', import.meta.url))) {
  return cliFile.includes(`${sep}node_modules${sep}`)
    ? { command: 'npx', args: [BRAND.cli, 'mcp'] }
    : { command: process.execPath, args: [cliFile, 'mcp'] };
}

async function registerMcp(path: string) {
  const config = await readJson<{ mcpServers?: Record<string, unknown> }>(path, {});
  config.mcpServers = {
    ...config.mcpServers,
    [BRAND.slug]: mcpCommand(),
  };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * Agent files (SPEC §13.3): CLAUDE.md and AGENTS.md sections, skills, Cursor rule and
 * MCP configs. Always refreshed: these belong to Sellbase, not to the owner.
 */
export async function writeAgentFiles(cwd: string) {
  const section = await readFile(join(assetsDir, 'templates/CLAUDE.sellbase.md'), 'utf8');
  await upsertManagedSection(join(cwd, 'CLAUDE.md'), section);
  // AGENTS.md is read by Codex, Cursor, Copilot, Gemini and others.
  await upsertManagedSection(join(cwd, 'AGENTS.md'), section);

  for (const skill of await readdir(join(assetsDir, 'skills'))) {
    await mkdir(join(cwd, '.claude/skills/sellbase', skill), { recursive: true });
    await cp(
      join(assetsDir, 'skills', skill, 'SKILL.md'),
      join(cwd, '.claude/skills/sellbase', skill, 'SKILL.md'),
    );
  }
  await mkdir(join(cwd, '.cursor/rules'), { recursive: true });
  await cp(join(assetsDir, 'templates/cursor-rule.mdc'), join(cwd, '.cursor/rules/sellbase.mdc'));

  await registerMcp(join(cwd, '.mcp.json'));
  await registerMcp(join(cwd, '.cursor/mcp.json'));
}

async function writeFrontendFiles(cwd: string, project: ProjectInfo) {
  const vite = project.framework === 'vite-react';
  await addComponents(
    cwd,
    [
      'theme',
      'product-card',
      'product-grid',
      'product-detail',
      'cart-drawer',
      'checkout',
      'order-status',
    ],
    { quiet: true, base: project.componentsBase },
  );
  const files: [target: string, template: string][] = vite
    ? [
        ['src/components/sellbase/provider.tsx', 'templates/provider.vite.tsx'],
        ['src/sellbase/admin-page.tsx', 'templates/admin-page.vite.tsx'],
      ]
    : [
        ['components/sellbase/provider.tsx', 'templates/provider.tsx'],
        [`${project.appDir}/admin/[[...path]]/page.tsx`, 'templates/admin-page.tsx'],
      ];
  const written: [string, string][] = [];
  for (const [target, template] of files) {
    if (await writeIfMissing(join(cwd, target), await readFile(join(assetsDir, template), 'utf8')))
      written.push([target, template]);
  }
  await trackFiles(cwd, written);
}

/**
 * Any site without React (plain HTML, WordPress, Vue, Astro…): the web components bundle
 * and the static admin, copied into the folder the site serves. config.js files hold only
 * public values (URL and anon key) and are the owner's to edit.
 */
export async function writeWebFiles(
  cwd: string,
  project: ProjectInfo,
  conn: { apiUrl: string; anonKey: string; sellbaseUrl: string },
) {
  const base = project.publicDir ? `${project.publicDir}/` : '';
  const tracked: [string, string][] = [];
  const copy = async (source: string, target: string) => {
    await mkdir(dirname(join(cwd, target)), { recursive: true });
    await cp(join(assetsDir, source), join(cwd, target));
    tracked.push([target, source]);
  };
  await copy('web/sellbase.js', `${base}sellbase/sellbase.js`);
  for (const file of ['index.html', 'admin.js', 'styles.css'])
    await copy(`admin-standalone/${file}`, `${base}admin/${file}`);
  await trackFiles(cwd, tracked);
  await writeIfMissing(
    join(cwd, `${base}sellbase/config.js`),
    `// Sellbase for this site. Public values only (never the service role key).\nwindow.SellbaseConfig = {\n  url: ${JSON.stringify(conn.sellbaseUrl)},\n  anonKey: ${JSON.stringify(conn.anonKey)},\n  locale: 'es',\n  // productUrl: '/products/{slug}', checkoutUrl: '/checkout', successUrl: '/gracias',\n};\n`,
  );
  await writeIfMissing(
    join(cwd, `${base}admin/config.js`),
    `// Store admin. Public values only (never the service role key).\nwindow.SellbaseAdminConfig = {\n  supabaseUrl: ${JSON.stringify(conn.apiUrl)},\n  supabaseAnonKey: ${JSON.stringify(conn.anonKey)},\n  locale: 'es',\n  // theme: { primary: '#181b3c' },\n};\n`,
  );
  return base;
}

export async function init(cwd: string, options: InitOptions) {
  const started = Date.now();
  console.log(bold(`\n${BRAND.name} init\n`));

  const project = await detectProject(cwd);
  log.step(
    project.framework === 'vite-react'
      ? `Vite + React project (${project.packageManager})`
      : project.framework === 'web'
        ? `Website without React (${project.publicDir ? `${project.publicDir}/` : 'root'} is served as-is)`
        : `Next.js project (${project.appDir}/, ${project.packageManager})`,
  );

  const conn = await resolveSupabase(cwd, options);
  // Fail before copying files, deploying or sending email if the destination is missing/invalid.
  const adminUrl = resolveAdminUrl({ ...options, local: conn.local });
  log.step(`Supabase ${conn.local ? 'local stack' : 'project'} at ${conn.apiUrl}`);

  const migrations = await copyBackendFiles(cwd);
  const configChanged = await configureFunctions(cwd, conn);
  log.step(`Copied ${migrations} migrations and ${FUNCTIONS.length} Edge Functions into supabase/`);

  if (!options.skipMigrations) {
    await applyBackend(cwd, conn, options, configChanged);
    log.step('Applied migrations and loaded the functions');
  }

  const { storeId, token, created, owner } = await withDb(conn.dbUrl, async (sql) => {
    const slug =
      options.storeName
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'store';
    const store = await ensureStore(sql, {
      name: options.storeName,
      slug,
      currency: options.currency,
      country: options.country,
      locale: options.locale,
      contactEmail: options.ownerEmail ?? null,
    });
    // pg_cron calls the jobs function from inside the database container.
    const jobsUrl = conn.local
      ? 'http://kong:8000/functions/v1/sellbase-jobs'
      : `${conn.apiUrl.replace(/\/+$/, '')}/functions/v1/sellbase-jobs`;
    await sql`select sellbase.configure_jobs(${jobsUrl}, ${conn.serviceRoleKey})`;
    // Local: an owner with a password, ready to sign in. Hosted: an email invitation.
    let owner: { email: string; password: string | null } | null = null;
    if (conn.local) {
      const email = options.ownerEmail ?? `admin@${slug}.test`;
      owner = { email, password: await createLocalOwner(conn, sql, store.id, email) };
    } else if (options.ownerEmail && adminUrl) {
      log.info(
        `Owner invitation redirects to ${adminUrl}. This exact URL must be allowed in Supabase Auth → URL Configuration → Redirect URLs.`,
      );
      await inviteOwner(conn, sql, store.id, options.ownerEmail, adminUrl);
    }
    return {
      storeId: store.id,
      created: store.created,
      owner,
      token: await createToken(sql, store.id, 'AI agent (sellbase init)'),
    };
  });
  log.step(
    created
      ? `Created the store "${options.storeName}" (${options.currency})`
      : 'Using the existing store',
  );
  if (owner?.password)
    log.step(`Created the admin owner ${owner.email} (password saved in .env.sellbase)`);
  else if (owner) log.step(`Admin owner: ${owner.email} (existing account)`);
  else if (options.ownerEmail)
    log.info(`Invited ${options.ownerEmail} as owner: check the inbox for the sign-in link.`);
  else
    log.info(
      'No owner yet: run init again with --owner-email you@example.com --admin-url https://example.com/admin to get an admin invitation.',
    );

  const sellbaseUrl = apiUrlFor(conn);
  await upsertEnvFile(
    join(cwd, '.env.sellbase'),
    {
      SELLBASE_URL: sellbaseUrl,
      SELLBASE_API_TOKEN: token,
      SUPABASE_ANON_KEY: conn.anonKey,
      ...(owner?.password
        ? { SELLBASE_ADMIN_EMAIL: owner.email, SELLBASE_ADMIN_PASSWORD: owner.password }
        : {}),
    },
    {
      secret: true,
      header:
        '# Sellbase agent credentials (secret; used by `npx sellbase mcp`). Never commit this file.',
    },
  );
  if (project.framework === 'web') {
    await ensureGitignore(cwd, ['.env.sellbase']);
    log.step('Wrote .env.sellbase (agent token, gitignored)');
    const where = await writeWebFiles(cwd, project, {
      apiUrl: conn.apiUrl,
      anonKey: conn.anonKey,
      sellbaseUrl,
    });
    log.step(
      `Added ${where}sellbase/ (web components + config.js) and ${where}admin/ (static admin)`,
    );
    log.info(
      `Add to every page's <head>: <script src="/sellbase/config.js"></script><script type="module" src="/sellbase/sellbase.js"></script>. Your agent can place the <sellbase-*> elements (skill add-storefront).`,
    );
  } else {
    // Public values only: the browser gets the anon key, never the service role key.
    const prefix = project.framework === 'vite-react' ? 'VITE_' : 'NEXT_PUBLIC_';
    await upsertEnvFile(join(cwd, '.env.local'), {
      [`${prefix}SUPABASE_URL`]: conn.apiUrl,
      [`${prefix}SUPABASE_ANON_KEY`]: conn.anonKey,
      [`${prefix}SELLBASE_URL`]: sellbaseUrl,
    });
    await ensureGitignore(cwd, ['.env.sellbase', '.env.local']);
    log.step('Wrote .env.local (public keys) and .env.sellbase (agent token, gitignored)');

    if (!options.skipInstall) {
      await installPackages(cwd, project, options);
      log.step('Installed @sellbase/react, @sellbase/admin and the sellbase CLI');
    }

    await writeFrontendFiles(cwd, project);
    log.step(
      project.framework === 'vite-react'
        ? 'Added storefront components (src/components/sellbase) and the admin page (src/sellbase/admin-page.tsx)'
        : 'Added storefront components (components/sellbase) and the admin (/admin)',
    );
    if (project.framework === 'vite-react')
      log.info(
        'Mount the admin at /admin: see the comment at the top of src/sellbase/admin-page.tsx (your agent can do it).',
      );
  }

  await writeAgentFiles(cwd);
  log.step(
    'Wrote CLAUDE.md and AGENTS.md sections, .claude/skills/sellbase, .cursor/rules, .mcp.json and .cursor/mcp.json',
  );

  if (options.seed) await seed({ url: sellbaseUrl, token, anonKey: conn.anonKey }, options.seed);

  console.log('');
  await printDoctor({ url: sellbaseUrl, token, anonKey: conn.anonKey }, { exitOnFail: false });
  if (owner) {
    console.log(
      `\n${bold('Admin:')} open /admin on your site and sign in as ${owner.email}${owner.password ? ` with the password in .env.sellbase (SELLBASE_ADMIN_PASSWORD)` : ''}.`,
    );
  }
  console.log(
    `\n${bold('Next step:')} open your AI agent in this folder and say:\n  "Configura mi tienda con Sellbase"\n`,
  );
  log.info(`Done in ${Math.round((Date.now() - started) / 1000)}s (store ${storeId}).`);
}
