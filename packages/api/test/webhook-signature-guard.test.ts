import { sellbaseError, type PaymentsAdapter } from '@sellbase/core';
import { describe, expect, it, vi } from 'vitest';
import type { Deps } from '../src/deps.js';
import { createWebhooksApp } from '../src/webhooks.js';

const secret = 'whsec_guard_fixture';
const body = '{"private":"raw webhook body"}';
const unauthorized = {
  error: {
    code: 'UNAUTHORIZED',
    message: 'Invalid webhook signature.',
    hint: 'Check that the webhook_secret matches the one in the provider dashboard.',
    details: {},
  },
};

function fixture(provider = 'stripe') {
  const event = { id: 'evt_header_guard', type: 'unrelated.fixture', data: {}, livemode: false };
  const verifyWebhook = vi.fn<PaymentsAdapter['verifyWebhook']>(async (request) => {
    await request.text();
    if (provider === 'stripe' && !request.headers.get('stripe-signature')?.trim()) {
      throw new Error('Signature required by test adapter');
    }
    return event;
  });
  const mapEvent = vi.fn<PaymentsAdapter['mapEvent']>().mockReturnValue(null);
  const unexpected = async (): Promise<never> => {
    throw new Error('Unexpected dependency');
  };
  const adapter: PaymentsAdapter = {
    id: provider,
    supportedMethods: () => [],
    createCheckout: unexpected,
    verifyWebhook,
    mapEvent,
    refund: unexpected,
    test: unexpected,
  };
  const storeId = vi.fn<Deps['storeId']>().mockResolvedValue('store_fixture');
  const payments = vi.fn<Deps['payments']>().mockResolvedValue(adapter);
  const secrets = vi.fn<Deps['secrets']>().mockResolvedValue({ webhook_secret: secret });
  const tx = Object.assign(
    vi.fn(async () => [{ event_id: event.id }]),
    {
      json: vi.fn((value: unknown) => value),
    },
  );
  const begin = vi.fn(async (work: (transaction: unknown) => Promise<unknown>) => work(tx));
  const sql = Object.assign(
    vi.fn(async () => []),
    { begin },
  );
  const deps: Deps = {
    sql: sql as unknown as Deps['sql'],
    storeId,
    payments,
    secrets,
    verifyUserJwt: unexpected,
    inviteUser: unexpected,
    shipping: unexpected,
    notify: unexpected,
    storage: {
      signedUrl: unexpected,
      upload: unexpected,
      publicUrl: () => {
        throw new Error('Unexpected storage access');
      },
    },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    publicApiUrl: 'https://shop.example.test',
    version: 'test',
  };
  const app = createWebhooksApp(deps);
  const request = (signature: string | null, routeProvider = provider) =>
    new Request(`https://shop.example.test/sellbase-webhooks/${routeProvider}`, {
      method: 'POST',
      headers: signature === null ? {} : { 'Stripe-Signature': signature },
      body,
    });
  return { app, request, storeId, payments, secrets, verifyWebhook, mapEvent, sql, tx, event };
}

describe('webhook signature header preflight', () => {
  it.each([
    { label: 'omitted', signature: null },
    { label: 'empty', signature: '' },
    { label: 'whitespace-only', signature: ' \t ' },
  ])(
    'rejects a $label Stripe signature before any lookup, body read or SQL',
    async ({ signature }) => {
      const f = fixture();
      const request = f.request(signature);
      const readBody = vi.spyOn(request, 'text');
      const response = await f.app.fetch(request);

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual(unauthorized);
      expect(f.storeId).not.toHaveBeenCalled();
      expect(f.payments).not.toHaveBeenCalled();
      expect(f.secrets).not.toHaveBeenCalled();
      expect(f.verifyWebhook).not.toHaveBeenCalled();
      expect(f.mapEvent).not.toHaveBeenCalled();
      expect(readBody).not.toHaveBeenCalled();
      expect(request.bodyUsed).toBe(false);
      expect(f.sql).not.toHaveBeenCalled();
      expect(f.sql.begin).not.toHaveBeenCalled();
      expect(f.tx).not.toHaveBeenCalled();
    },
  );

  it('keeps an unsigned Stripe request unauthorized when store lookup would fail', async () => {
    const f = fixture();
    f.storeId.mockRejectedValue(
      sellbaseError('INTERNAL_ERROR', 'Store lookup failed.', 'Fixture.'),
    );
    const response = await f.app.fetch(f.request(null));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(unauthorized);
    expect(f.storeId).not.toHaveBeenCalled();
    expect(f.payments).not.toHaveBeenCalled();
    expect(f.secrets).not.toHaveBeenCalled();
    expect(f.verifyWebhook).not.toHaveBeenCalled();
    expect(f.sql.begin).not.toHaveBeenCalled();
  });

  it('passes a present header and the untouched raw request to adapter verification', async () => {
    const f = fixture();
    const request = f.request('t=fixture,v1=adapter-verified-fixture');
    f.verifyWebhook.mockImplementationOnce(async (received, receivedSecret) => {
      expect(received).toBe(request);
      expect(received.bodyUsed).toBe(false);
      expect(receivedSecret).toBe(secret);
      expect(await received.text()).toBe(body);
      return f.event;
    });
    const response = await f.app.fetch(request);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true, outcome: 'ignored' });
    expect(f.storeId).toHaveBeenCalledOnce();
    expect(f.payments).toHaveBeenCalledExactlyOnceWith('store_fixture');
    expect(f.secrets).toHaveBeenCalledExactlyOnceWith('store_fixture', 'stripe');
    expect(f.verifyWebhook).toHaveBeenCalledExactlyOnceWith(request, secret);
    expect(f.mapEvent).toHaveBeenCalledExactlyOnceWith(f.event);
    expect(f.sql.begin).toHaveBeenCalledOnce();
  });

  it('does not authenticate a present header that the adapter rejects', async () => {
    const f = fixture();
    const request = f.request('present-but-invalid');
    f.verifyWebhook.mockRejectedValueOnce(new Error('Invalid provider signature'));
    const response = await f.app.fetch(request);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(unauthorized);
    expect(f.storeId).toHaveBeenCalledOnce();
    expect(f.payments).toHaveBeenCalledExactlyOnceWith('store_fixture');
    expect(f.secrets).toHaveBeenCalledExactlyOnceWith('store_fixture', 'stripe');
    expect(f.verifyWebhook).toHaveBeenCalledExactlyOnceWith(request, secret);
    expect(f.mapEvent).not.toHaveBeenCalled();
    expect(f.sql.begin).not.toHaveBeenCalled();
  });

  it('lets another provider verify a request without a Stripe header', async () => {
    const f = fixture('other-provider');
    const request = f.request(null);
    const response = await f.app.fetch(request);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true, outcome: 'ignored' });
    expect(f.secrets).toHaveBeenCalledExactlyOnceWith('store_fixture', 'other-provider');
    expect(f.verifyWebhook).toHaveBeenCalledExactlyOnceWith(request, secret);
    expect(f.sql.begin).toHaveBeenCalledOnce();
  });

  it('preserves the configuration error for an unknown provider', async () => {
    const f = fixture();
    const request = f.request(null, 'unknown-provider');
    const response = await f.app.fetch(request);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    expect(f.storeId).toHaveBeenCalledOnce();
    expect(f.payments).toHaveBeenCalledExactlyOnceWith('store_fixture');
    expect(f.secrets).toHaveBeenCalledExactlyOnceWith('store_fixture', 'unknown-provider');
    expect(f.verifyWebhook).not.toHaveBeenCalled();
    expect(request.bodyUsed).toBe(false);
    expect(f.sql.begin).not.toHaveBeenCalled();
  });
});
