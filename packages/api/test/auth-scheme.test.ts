import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiToken } from '../src/auth.js';
import { createTestStore, sql, type TestStore } from './helpers.js';

let s: TestStore;
let other: TestStore;

beforeAll(async () => {
  s = await createTestStore();
  other = await createTestStore();
});

afterAll(async () => {
  await sql.end();
});

describe('API token authorization scheme', () => {
  it.each(['Sellbase', 'sellbase', 'Bearer'])(
    'accepts an existing token with %s without replacing its stored identity',
    async (scheme) => {
      const { id, token } = await createApiToken(s.deps, {
        storeId: s.storeId,
        name: 'existing-credential',
        scopes: [],
      });
      const res = await s.request('GET', '/store', {
        headers: { authorization: `${scheme} ${token}` },
      });
      expect(res.status).toBe(200);
      const [stored] = await sql<
        { id: string; scopes: string[]; last_used_at: Date | null; revoked_at: Date | null }[]
      >`
        select id, scopes, last_used_at, revoked_at from sellbase.api_tokens
         where id = ${id} and store_id = ${s.storeId}`;
      expect(stored).toMatchObject({ id, scopes: [], revoked_at: null });
      expect(stored?.last_used_at).not.toBeNull();
    },
  );

  it('allows a zero-scope token to read doctor without provider calls', async () => {
    const token = await s.token([]);
    const payments = vi.spyOn(s.deps, 'payments');
    const notify = vi.spyOn(s.deps, 'notify');
    const secrets = vi.spyOn(s.deps, 'secrets');
    try {
      const res = await s.request('GET', '/doctor', {
        headers: { authorization: `Sellbase ${token}` },
      });
      expect(res.status).toBe(200);
      expect(res.body.checks).toContainEqual(
        expect.objectContaining({ id: 'schema', status: 'ok', message: 'Schema 0015.' }),
      );
      expect(payments).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      expect(secrets).not.toHaveBeenCalled();
    } finally {
      payments.mockRestore();
      notify.mockRestore();
      secrets.mockRestore();
    }
  });

  it('rejects an unknown custom-scheme token', async () => {
    const res = await s.request('GET', '/store', {
      headers: { authorization: 'Sellbase sb_live_unknown_fixture' },
    });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it("rejects another store's token with the custom scheme", async () => {
    const token = await other.token([]);
    const res = await s.request('GET', '/store', {
      headers: { authorization: `Sellbase ${token}` },
    });
    expect(res.status).toBe(401);
  });

  it.each([
    ['Sellbase', 'expired'],
    ['Sellbase', 'revoked'],
    ['Bearer', 'expired'],
    ['Bearer', 'revoked'],
  ])('rejects a %s token when it is %s', async (scheme, state) => {
    const { id, token } = await createApiToken(s.deps, {
      storeId: s.storeId,
      name: `invalid-${state}`,
      scopes: [],
    });
    if (state === 'expired') {
      await sql`
        update sellbase.api_tokens set expires_at = now() - interval '1 second' where id = ${id}`;
    } else {
      await sql`update sellbase.api_tokens set revoked_at = now() where id = ${id}`;
    }
    const res = await s.request('GET', '/store', {
      headers: { authorization: `${scheme} ${token}` },
    });
    expect(res.status).toBe(401);
    const [row] = await sql<{ last_used_at: Date | null }[]>`
      select last_used_at from sellbase.api_tokens where id = ${id}`;
    expect(row?.last_used_at).toBeNull();
  });

  it('still enforces scopes before a mutation', async () => {
    const token = await s.token([]);
    const res = await s.request('POST', '/products', {
      headers: { authorization: `Sellbase ${token}` },
      body: { type: 'digital', title: 'Must not be created', variants: [{ price_amount: 100 }] },
    });
    expect(res.status).toBe(403);
    expect(res.body.error.details.required_scope).toBe('catalog:write');
    const [count] = await sql<{ n: number }[]>`
      select count(*)::int as n from sellbase.products where store_id = ${s.storeId}`;
    expect(count?.n).toBe(0);
  });

  it('retains Bearer staff sessions and rejects them under the API-token scheme', async () => {
    const jwt = await s.staff('owner');
    const accepted = await s.request('GET', '/store', {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(accepted.status).toBe(200);
    const verifyUserJwt = vi.spyOn(s.deps, 'verifyUserJwt');
    const storeId = vi.spyOn(s.deps, 'storeId');
    try {
      const rejected = await s.request('GET', '/store', {
        headers: { authorization: `Sellbase ${jwt}` },
      });
      expect(rejected.status).toBe(401);
      expect(verifyUserJwt).not.toHaveBeenCalled();
      // register() reads the store once; resolveActor must reject the wrong
      // credential kind before doing its own store lookup or JWT verification.
      expect(storeId).toHaveBeenCalledTimes(1);
    } finally {
      verifyUserJwt.mockRestore();
      storeId.mockRestore();
    }
  });
});
