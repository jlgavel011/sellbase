import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { API_TOKEN_AUTH_SCHEME, BRAND, routes } from '@sellbase/core';
import { createSellbase } from '@sellbase/sdk';
import type { Deps } from '../src/deps.js';
import { registerStore } from '../src/handlers/store.js';
import { installErrorHandler } from '../src/http.js';

const SENDER = 'Configured Store <delivery@example.test>';

function setup(sender: string | null | undefined) {
  const sql = vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
    const query = parts.join('?');
    if (query.includes('from sellbase.staff_members')) {
      return [{ role: String(values.at(-1)).replace('-user', '') }];
    }
    if (query.includes('update sellbase.api_tokens')) {
      return [{ id: 'read-only-token', scopes: ['catalog:read'] }];
    }
    if (query.includes('from sellbase.integrations')) return [];
    throw new Error('Unexpected database operation');
  });
  const forbidden = vi.fn(async () => {
    throw new Error('Sender metadata must not access a provider or its credentials');
  });
  const notificationSender = vi.fn(async () => sender ?? null);
  const deps: Deps = {
    sql: sql as unknown as Deps['sql'],
    storeId: async () => 'store-id',
    verifyUserJwt: async (jwt) =>
      ['owner', 'admin', 'staff'].includes(jwt) ? `${jwt}-user` : null,
    inviteUser: forbidden,
    secrets: forbidden,
    payments: forbidden,
    shipping: forbidden,
    notify: forbidden,
    storage: {
      signedUrl: forbidden,
      upload: forbidden,
      publicUrl: () => {
        throw new Error('Unexpected storage operation');
      },
    },
    now: () => new Date(),
    publicApiUrl: 'https://api.example.test/sellbase-api',
    version: 'test',
    ...(sender === undefined ? {} : { notificationSender }),
  };
  const app = new Hono().basePath('/sellbase-api/v1');
  installErrorHandler(app);
  registerStore(app, deps, { validateResponses: true });
  return { app, forbidden, notificationSender };
}

describe('notification sender metadata', () => {
  it.each(['owner', 'admin'])(
    'reports the server value to %s through the existing SDK',
    async (token) => {
      const { app, forbidden, notificationSender } = setup(SENDER);
      const sdk = createSellbase({
        url: 'https://api.example.test/sellbase-api',
        token,
        fetch: async (input, init) => app.fetch(new Request(input, init)),
      });
      expect(await sdk.admin.integrations.list()).toEqual({
        data: [],
        notification_sender: SENDER,
      });
      expect(notificationSender).toHaveBeenCalledWith('store-id');
      expect(forbidden).not.toHaveBeenCalled();
    },
  );

  it.each([
    { token: undefined, status: 401 },
    { token: 'staff', status: 403 },
    { token: 'sb_live_readonly_fixture', status: 403 },
  ])(
    'does not resolve metadata for unauthorized callers ($status, $token)',
    async ({ token, status }) => {
      const { app, forbidden, notificationSender } = setup(SENDER);
      const scheme = token?.startsWith(BRAND.tokenPrefix) ? API_TOKEN_AUTH_SCHEME : 'Bearer';
      const response = await app.request('/sellbase-api/v1/integrations', {
        headers: token ? { authorization: `${scheme} ${token}` } : {},
      });
      expect(response.status).toBe(status);
      expect(notificationSender).not.toHaveBeenCalled();
      expect(forbidden).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, null])(
    'reports unknown when a custom runtime has no sender (%s)',
    async (sender) => {
      const { app, forbidden } = setup(sender);
      const response = await app.request('/sellbase-api/v1/integrations', {
        headers: { authorization: 'Bearer owner' },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ data: [], notification_sender: null });
      expect(forbidden).not.toHaveBeenCalled();
    },
  );

  it('keeps the shared response contract compatible with older servers', () => {
    expect(routes.integrationsList.response.parse({ data: [] })).toEqual({ data: [] });
  });
});
