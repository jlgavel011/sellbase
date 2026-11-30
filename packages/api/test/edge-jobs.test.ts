import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ deps: vi.fn(), runJobs: vi.fn() }));
vi.mock('../src/edge/adapters.js', () => ({ deps: mocks.deps }));
vi.mock('../src/jobs.js', () => ({ runJobs: mocks.runJobs }));

type Handler = (request: Request) => Response | Promise<Response>;
type PhaseOptions = { onPhase?: (phase: string) => void };

const serviceKey = 'service-role-secret-fixture';
const dependencies = {};
const summary = { processed: 2, failed: 0, webhooks: { sent: 1, failed: 0 } };
let environment: Record<string, string | undefined>;

beforeEach(() => {
  vi.resetModules();
  mocks.deps.mockReset().mockReturnValue(dependencies);
  mocks.runJobs.mockReset().mockResolvedValue(summary);
  vi.spyOn(console, 'info').mockImplementation(() => {});
  environment = {
    SUPABASE_SERVICE_ROLE_KEY: serviceKey,
    SUPABASE_DB_URL:
      'postgresql://db-user-fixture:db-password-fixture@private-project.pooler.supabase.com:6543/private-database',
    SB_EXECUTION_ID: 'execution-fixture',
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function loadHandler() {
  const handlers: Handler[] = [];
  vi.stubGlobal('Deno', {
    serve: (handler: Handler) => handlers.push(handler),
    env: { get: (name: string) => environment[name] },
    version: { deno: 'deno-version-fixture' },
  });
  await import('../src/edge/jobs.js');
  expect(handlers).toHaveLength(1);
  return handlers[0]!;
}

function request(authorization: string | null = `Bearer ${serviceKey}`) {
  return new Request('https://project.example.test/functions/v1/sellbase-jobs', {
    method: 'POST',
    headers: authorization === null ? {} : { authorization },
    body: 'private-request-body-fixture',
  });
}

function records() {
  return vi.mocked(console.info).mock.calls.map(([entry]) => JSON.parse(String(entry)));
}

describe('scheduled jobs edge entry point', () => {
  it.each([
    { label: 'missing bearer', key: serviceKey, authorization: null },
    { label: 'incorrect bearer', key: serviceKey, authorization: 'Bearer wrong-key' },
    { label: 'missing configured key', key: undefined, authorization: 'Bearer undefined' },
    { label: 'empty configured key', key: '', authorization: 'Bearer ' },
  ])('rejects $label before running or logging work', async ({ key, authorization }) => {
    const handler = await loadHandler();
    // Dependencies boot with valid configuration; the handler still fails closed
    // if that configuration is unavailable when a request is authenticated.
    environment.SUPABASE_SERVICE_ROLE_KEY = key;
    const response = await handler(request(authorization));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    expect(mocks.runJobs).not.toHaveBeenCalled();
    expect(console.info).not.toHaveBeenCalled();
  });

  it('awaits authorized work and logs correlated phases without request or database secrets', async () => {
    let complete!: (value: typeof summary) => void;
    const finished = new Promise<typeof summary>((resolve) => {
      complete = resolve;
    });
    mocks.runJobs.mockImplementation((_deps: unknown, options: PhaseOptions) => {
      options.onPhase?.('events.scan');
      options.onPhase?.('notification_delivery');
      return finished;
    });
    const handler = await loadHandler();
    let responded = false;
    const pending = Promise.resolve(handler(request())).then((response) => {
      responded = true;
      return response;
    });
    await Promise.resolve();
    expect(responded).toBe(false);
    const earlyCompletions = records().filter(
      (entry) => entry.phase === 'request' && entry.state === 'complete',
    );
    complete(summary);
    const response = await pending;

    expect(earlyCompletions).toHaveLength(0);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(summary);
    expect(mocks.deps).toHaveBeenCalledExactlyOnceWith({ applicationName: 'sellbase-jobs' });
    expect(mocks.runJobs).toHaveBeenCalledExactlyOnceWith(dependencies, {
      onPhase: expect.any(Function),
    });
    const logs = records();
    const first = logs[0];
    expect(first).toMatchObject({ phase: 'request', state: 'start' });
    expect(logs.at(-1)).toMatchObject({ phase: 'request', state: 'complete' });
    expect(
      logs.filter((entry) => entry.phase === 'request' && entry.state === 'complete'),
    ).toHaveLength(1);
    expect(logs).toContainEqual(
      expect.objectContaining({ phase: 'notification_delivery', state: 'complete' }),
    );
    for (const entry of logs) {
      expect(entry).toEqual({
        event: 'sellbase.jobs',
        runtime: 'deno-version-fixture',
        boot_id: first.boot_id,
        request_id: first.request_id,
        execution_id: 'execution-fixture',
        phase: expect.any(String),
        state: expect.stringMatching(/^(start|complete)$/),
        phase_ms: expect.any(Number),
        elapsed_ms: expect.any(Number),
        db_endpoint: { kind: 'shared_transaction_pooler', port: 6543 },
      });
      expect(entry.phase_ms).toBeGreaterThanOrEqual(0);
      expect(entry.elapsed_ms).toBeGreaterThanOrEqual(0);
    }
    expect(first.boot_id).toEqual(expect.any(String));
    expect(first.request_id).toEqual(expect.any(String));
    const logged = JSON.stringify(vi.mocked(console.info).mock.calls);
    for (const secret of [
      serviceKey,
      'db-user-fixture',
      'db-password-fixture',
      'private-project.pooler.supabase.com',
      'private-database',
      'private-request-body-fixture',
    ]) {
      expect(logged).not.toContain(secret);
    }
  });

  it('logs one request completion when work succeeds without reporting phases', async () => {
    const handler = await loadHandler();
    const response = await handler(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(summary);
    expect(records().map(({ phase, state }) => ({ phase, state }))).toEqual([
      { phase: 'request', state: 'start' },
      { phase: 'request', state: 'complete' },
    ]);
  });

  it('reports the whole request duration separately from its final phase', async () => {
    let clock = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    mocks.runJobs.mockImplementation(async (_deps: unknown, options: PhaseOptions) => {
      clock = 1010;
      options.onPhase?.('events.scan');
      clock = 1040;
      options.onPhase?.('notification_delivery');
      clock = 1065;
      return summary;
    });
    const handler = await loadHandler();
    expect((await handler(request())).status).toBe(200);
    expect(records().slice(-2)).toMatchObject([
      { phase: 'notification_delivery', state: 'complete', phase_ms: 25, elapsed_ms: 65 },
      { phase: 'request', state: 'complete', phase_ms: 65, elapsed_ms: 65 },
    ]);
  });

  it.each([
    { code: 'ECONNRESET', expected: 'ECONNRESET' },
    { code: 'private-error-detail-fixture', expected: 'UNKNOWN' },
    { code: 42, expected: 'UNKNOWN' },
  ])(
    'returns a retryable 503 and reports only safe error code $expected',
    async ({ code, expected }) => {
      mocks.runJobs.mockImplementation(async (_deps: unknown, options: PhaseOptions) => {
        options.onPhase?.('events.scan');
        throw Object.assign(new Error(`private-error-message-fixture ${serviceKey}`), { code });
      });
      const handler = await loadHandler();
      const response = await handler(request());
      const body = await response.json();
      expect(response.status).toBe(503);
      const failed = records().at(-1);
      expect(failed).toMatchObject({
        phase: 'events.scan',
        state: 'failed',
        error_code: expected,
      });
      expect(body).toEqual({
        error: {
          code: 'JOBS_FAILED',
          message: 'Scheduled work could not finish.',
          hint: 'Inspect the request phase logs; unfinished durable work will be retried.',
          details: { request_id: failed.request_id },
        },
      });
      const exposed = JSON.stringify([body, vi.mocked(console.info).mock.calls]);
      expect(exposed).not.toContain(serviceKey);
      expect(exposed).not.toContain('private-error-message-fixture');
      expect(exposed).not.toContain('private-error-detail-fixture');
    },
  );

  it.each([false, true])(
    'preserves the worker result when logging throws (worker fails: %s)',
    async (fails) => {
      vi.mocked(console.info).mockImplementation(() => {
        throw new Error('diagnostic sink unavailable');
      });
      mocks.runJobs.mockImplementation(async (_deps: unknown, options: PhaseOptions) => {
        options.onPhase?.('notification_delivery');
        if (fails) throw new Error('worker unavailable');
        return summary;
      });
      const handler = await loadHandler();
      const response = await handler(request());
      expect(response.status).toBe(fails ? 503 : 200);
      expect(mocks.runJobs).toHaveBeenCalledTimes(1);
      const body = await response.json();
      if (fails) expect(body).toMatchObject({ error: { code: 'JOBS_FAILED' } });
      else expect(body).toEqual(summary);
    },
  );
});
