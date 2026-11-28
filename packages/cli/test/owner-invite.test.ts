import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type postgres from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAdminUrl } from '../src/admin-url.js';
import { init, type InitOptions } from '../src/init.js';
import { createLocalOwner, inviteOwner, type SupabaseConnection } from '../src/project.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('owner invitation destination', () => {
  it('requires an explicit URL only when a hosted owner will be invited', () => {
    expect(() => resolveAdminUrl({ local: false, ownerEmail: 'owner@example.com' })).toThrow(
      /--admin-url is required/,
    );
    expect(resolveAdminUrl({ local: false })).toBeUndefined();
    expect(resolveAdminUrl({ local: true, ownerEmail: 'owner@example.com' })).toBeUndefined();
    expect(resolveAdminUrl({ local: true })).toBeUndefined();
  });

  it.each([
    'https://shop.example.com/admin',
    'https://shop.example.com/admin/',
    'https://shop.example.com/store/admin/',
    'http://localhost:5173/admin',
    'http://127.0.0.1:3000/admin',
    'http://[::1]:8080/admin/',
  ])('preserves the exact admin path in %s', (adminUrl) => {
    expect(resolveAdminUrl({ local: false, ownerEmail: 'owner@example.com', adminUrl })).toBe(
      adminUrl,
    );
  });

  it.each([
    '',
    '/admin',
    '//shop.example.com/admin',
    'javascript:alert(1)',
    'http://shop.example.com/admin',
    'http://localhost.example.com/admin',
    'https://owner:password@shop.example.com/admin',
    'https://shop.example.com/admin?next=/elsewhere',
    'https://shop.example.com/admin/#/',
    'https://*.example.com/admin',
    'https://shop.example.com/**',
    ' https://shop.example.com/admin ',
  ])('rejects an invalid or ambiguous destination: %s', (adminUrl) => {
    expect(() => resolveAdminUrl({ local: false, adminUrl })).toThrow(/Invalid --admin-url/);
  });

  it.each([undefined, 'http://shop.example.com/admin'])(
    'stops init before writing files or contacting services when admin URL is %s',
    async (adminUrl) => {
      const cwd = await mkdtemp(join(tmpdir(), 'sellbase-owner-invite-'));
      const fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal('fetch', fetchMock);
      vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await writeFile(join(cwd, 'index.html'), '<h1>My site</h1>');
        const options: InitOptions = {
          yes: true,
          storeName: 'My store',
          currency: 'USD',
          country: 'US',
          locale: 'en',
          ownerEmail: 'owner@example.com',
          adminUrl,
          supabaseUrl: 'https://project.supabase.co',
          anonKey: 'test-anon-key',
          serviceRoleKey: 'test-service-role-key',
          dbUrl: 'postgresql://example.invalid/database',
          supabaseCli: 'supabase',
          skipMigrations: true,
          skipInstall: true,
        };
        await expect(init(cwd, options)).rejects.toThrow(/--admin-url/);
        expect(await readdir(cwd)).toEqual(['index.html']);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );
});

const conn: SupabaseConnection = {
  apiUrl: 'https://project.supabase.co/',
  anonKey: 'test-anon-key',
  serviceRoleKey: 'test-service-role-key',
  dbUrl: 'postgresql://example.invalid/database',
  local: false,
};

describe('owner Auth requests', () => {
  it('sends the encoded redirect as a query parameter and grants the invited user ownership', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: 'invited-user' }));
    vi.stubGlobal('fetch', fetchMock);
    const sql = vi.fn().mockResolvedValue([]);
    const adminUrl = 'https://shop.example.com/store/admin/';

    await inviteOwner(
      conn,
      sql as unknown as postgres.Sql,
      'store-id',
      'owner@example.com',
      adminUrl,
    );

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `https://project.supabase.co/auth/v1/invite?redirect_to=${encodeURIComponent(adminUrl)}`,
      {
        method: 'POST',
        headers: {
          apikey: conn.serviceRoleKey,
          authorization: `Bearer ${conn.serviceRoleKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ email: 'owner@example.com', data: {} }),
      },
    );
    expect(sql).toHaveBeenCalledOnce();
    expect(sql.mock.calls[0]?.slice(1)).toEqual(['store-id', 'invited-user']);
  });

  it('keeps local owner creation email-free and does not require an admin URL', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: 'local-user' }));
    vi.stubGlobal('fetch', fetchMock);
    const sql = vi.fn().mockResolvedValue([]);

    const password = await createLocalOwner(
      { ...conn, apiUrl: 'http://127.0.0.1:54321', local: true },
      sql as unknown as postgres.Sql,
      'store-id',
      'owner@example.com',
    );

    expect(password).toMatch(/^Sb-/);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      'http://127.0.0.1:54321/auth/v1/admin/users',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'owner@example.com', password, email_confirm: true }),
      }),
    );
  });
});
