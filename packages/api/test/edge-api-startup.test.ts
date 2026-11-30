import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (request: Request) => Response | Promise<Response>;
type StoreRow = { id: string };
const storeId = '10000000-0000-4000-8000-000000000001';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

let query = vi.fn<() => Promise<StoreRow[]>>();
let createSql = vi.fn(() => query);
let serve = vi.fn<(handler: Handler) => void>();

async function request(path: string, init?: RequestInit) {
  const handler = serve.mock.calls[0]?.[0];
  if (!handler) throw new Error('The Edge API has not started serving.');
  return handler(new Request(`https://api.test/sellbase-api/v1${path}`, init));
}

beforeEach(() => {
  vi.resetModules();
  query = vi.fn<() => Promise<StoreRow[]>>();
  createSql = vi.fn(() => query);
  serve = vi.fn<(handler: Handler) => void>();
  vi.doMock('../src/db.js', () => ({ createSql }));
  const env = new Map([
    ['SUPABASE_URL', 'https://example.supabase.co'],
    ['SUPABASE_SERVICE_ROLE_KEY', 'test-service-role'],
    ['SUPABASE_DB_URL', 'postgresql://test.invalid/postgres'],
  ]);
  vi.stubGlobal('Deno', { env: { get: (name: string) => env.get(name) }, serve });
});

afterEach(() => {
  vi.doUnmock('../src/db.js');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('Edge API startup', () => {
  it('settles the initial store lookup before serving and reuses its cache', async () => {
    const started = gate();
    const ready = gate();
    query.mockImplementationOnce(async () => {
      started.release();
      await ready.promise;
      return [{ id: storeId }];
    });
    const loading = import('../src/edge/api.js');
    try {
      const first = await Promise.race([
        started.promise.then(() => 'lookup'),
        loading.then(() => 'served'),
      ]);
      expect(first).toBe('lookup');
      expect(serve).not.toHaveBeenCalled();
      ready.release();
      await loading;
      expect(serve).toHaveBeenCalledTimes(1);
      expect(createSql).toHaveBeenCalledTimes(1);

      // Use the real router and dependencies: the cached store still precedes
      // the normal anonymous rejection, without another SQL call or client.
      expect((await request('/doctor')).status).toBe(401);
      expect(query).toHaveBeenCalledTimes(1);
      expect(createSql).toHaveBeenCalledTimes(1);
    } finally {
      ready.release();
      await loading;
    }
  });

  it('serves OpenAPI and CORS before a store exists and retries after installation', async () => {
    query.mockResolvedValueOnce([]);
    await import('../src/edge/api.js');
    expect(query).toHaveBeenCalledTimes(1);

    const schema = await request('/openapi.json');
    expect(schema.status).toBe(200);
    expect(await schema.json()).toHaveProperty('openapi');
    const preflight = await request('/doctor', {
      method: 'OPTIONS',
      headers: { origin: 'https://shop.test', 'access-control-request-method': 'GET' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect(query).toHaveBeenCalledTimes(1);

    query.mockResolvedValue([{ id: storeId }]);
    expect((await request('/doctor')).status).toBe(401);
    expect(query).toHaveBeenCalledTimes(2);
    expect(createSql).toHaveBeenCalledTimes(1);
  });

  it('does not log a startup connection error or prevent a later request retry', async () => {
    const logs = (['error', 'warn', 'info', 'log'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    query.mockRejectedValueOnce(
      new Error('postgresql://test:synthetic-secret@example.invalid/postgres'),
    );
    await import('../src/edge/api.js');
    expect(query).toHaveBeenCalledTimes(1);
    expect(serve).toHaveBeenCalledTimes(1);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    expect((await request('/openapi.json')).status).toBe(200);

    query.mockResolvedValue([{ id: storeId }]);
    expect((await request('/doctor')).status).toBe(401);
    expect(query).toHaveBeenCalledTimes(2);
    expect(createSql).toHaveBeenCalledTimes(1);
  });
});
