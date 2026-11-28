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
