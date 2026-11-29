import { describe, expect, it, vi } from 'vitest';
import { resendNotify } from '../src/index.js';

function adapterFor(response: Response) {
  const fetch = vi.fn(async () => response);
  return {
    fetch,
    adapter: resendNotify({ apiKey: 're_test', from: 'Store <orders@shop.test>', fetch }),
  };
}

describe('resendNotify connection test', () => {
  it('reports verified domains with a full-access key without sending email', async () => {
    const { adapter, fetch } = adapterFor(
      Response.json({
        data: [
          { name: 'shop.test', status: 'verified' },
          { name: 'pending.test', status: 'pending' },
        ],
      }),
    );

    await expect(adapter.test()).resolves.toEqual({
      ok: true,
      message: 'Resend connected. Verified domains: shop.test.',
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://api.resend.com/domains',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('accepts the documented sending-only scope response without claiming delivery', async () => {
    const { adapter, fetch } = adapterFor(
      Response.json(
        {
          name: 'restricted_api_key',
          message: 'This API key is restricted to only send emails.',
        },
        { status: 401 },
      ),
    );

    await expect(adapter.test()).resolves.toEqual({
      ok: true,
      message:
        'Resend accepted a sending-only API key. Sender verification and email delivery remain unverified; send a test email to an approved address.',
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://api.resend.com/domains',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it.each([
    { status: 400, name: 'validation_error', message: 'API key is invalid' },
    { status: 401, name: 'validation_error', message: 'API key is invalid' },
    { status: 401, name: 'missing_api_key', message: 'Missing API Key' },
    {
      status: 401,
      name: 'unknown_error',
      message: 'This API key is restricted to only send emails.',
    },
    { status: 403, name: 'restricted_api_key', message: 'API key is not active' },
    {
      status: 403,
      name: 'invalid_permission',
      message: 'Access token is missing required scopes.',
    },
    { status: 429, name: 'rate_limit_exceeded', message: 'Too many requests' },
  ])('rejects $status $name instead of treating it as a valid scoped key', async (error) => {
    const { adapter } = adapterFor(Response.json(error, { status: error.status }));

    await expect(adapter.test()).rejects.toMatchObject({
      name: 'SellbaseError',
      details: { status: error.status, resend_error: error.name },
    });
  });

  it.each([
    Response.json({ message: 'Unauthorized' }, { status: 401 }),
    new Response('not JSON', { status: 401 }),
  ])('rejects malformed or unclassified authentication failures', async (response) => {
    const { adapter } = adapterFor(response);

    await expect(adapter.test()).rejects.toMatchObject({
      name: 'SellbaseError',
      code: 'UNAUTHORIZED',
      details: { status: 401 },
    });
  });

  it('does not turn a sending failure into a successful delivery', async () => {
    const { adapter, fetch } = adapterFor(
      Response.json({ name: 'restricted_api_key', message: 'Restricted' }, { status: 401 }),
    );

    await expect(
      adapter.send({
        to: 'owner@shop.test',
        subject: 'Test',
        html: '<p>Test</p>',
        text: 'Test',
        idempotency_key: 'test-send-rejected',
      }),
    ).rejects.toMatchObject({
      name: 'SellbaseError',
      code: 'UNAUTHORIZED',
      details: { status: 401, resend_error: 'restricted_api_key' },
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://api.resend.com/emails',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});

describe('resendNotify delivery acknowledgment and deadlines', () => {
  const message = {
    to: 'buyer@shop.test',
    subject: 'Order confirmation',
    html: '<p>Order received</p>',
    text: 'Order received',
    idempotency_key: 'stable-delivery-key',
  };

  it.each([
    { name: 'missing ID', body: {} },
    { name: 'empty ID', body: { id: '' } },
    { name: 'whitespace ID', body: { id: '   ' } },
    { name: 'non-string ID', body: { id: 42 } },
    { name: 'null response', body: null },
  ])('rejects an ambiguous success with $name', async ({ body }) => {
    const { adapter } = adapterFor(Response.json(body));
    await expect(adapter.send(message)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Resend did not return a message ID; delivery is unconfirmed.',
    });
  });

  it.each(['', 'not JSON'])('rejects an unreadable success body: %j', async (body) => {
    const { adapter } = adapterFor(new Response(body, { status: 200 }));
    await expect(adapter.send(message)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Resend did not return a message ID; delivery is unconfirmed.',
    });
  });

  it('retries an ambiguous response with the same request and idempotency key', async () => {
    const doFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ id: 'accepted-message' }));
    const adapter = resendNotify({
      apiKey: 're_test',
      from: 'Store <orders@shop.test>',
      fetch: doFetch,
    });

    await expect(adapter.send(message)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    await expect(adapter.send(message)).resolves.toEqual({
      provider_message_id: 'accepted-message',
    });
    const requests = doFetch.mock.calls.map(([, init]) => ({
      body: init?.body,
      key: new Headers(init?.headers).get('idempotency-key'),
    }));
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[0]?.key).toBe(message.idempotency_key);
  });

  it.each(['headers', 'body'] as const)(
    'bounds a stalled response %s with one deadline',
    async (phase) => {
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const doFetch = vi.fn<typeof fetch>((_url, init) => {
          signal = init?.signal ?? undefined;
          if (!signal) throw new Error('The request must be cancellable.');
          const requestSignal = signal;
          if (phase === 'headers') {
            return new Promise<Response>((_resolve, reject) => {
              requestSignal.addEventListener(
                'abort',
                () => reject(new DOMException('Aborted', 'AbortError')),
                { once: true },
              );
            });
          }
          // Headers consume part of the budget; reading the body must not restart it.
          return new Promise<Response>((resolve) => {
            setTimeout(() => {
              resolve(
                new Response(
                  new ReadableStream({
                    start(controller) {
                      requestSignal.addEventListener(
                        'abort',
                        () => controller.error(new DOMException('Aborted', 'AbortError')),
                        { once: true },
                      );
                    },
                  }),
                ),
              );
            }, 4_000);
          });
        });
        const adapter = resendNotify({
          apiKey: 're_test',
          from: 'Store <orders@shop.test>',
          fetch: doFetch,
        });
        const failure = expect(adapter.send(message)).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
          details: { timeout_ms: 10_000 },
        });

        await vi.advanceTimersByTimeAsync(9_999);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await failure;
        expect(signal?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('clears the request deadline after a confirmed delivery', async () => {
    vi.useFakeTimers();
    try {
      const { adapter } = adapterFor(Response.json({ id: 'accepted-message' }));
      await expect(adapter.send(message)).resolves.toEqual({
        provider_message_id: 'accepted-message',
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
