import { describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import {
  checkoutLineItems,
  stripePayments,
  toStripeForm,
  verifyStripeSignature,
} from '../src/index.js';

async function sign(payload: string, secret: string, t: number) {
  return Stripe.webhooks.generateTestHeaderStringAsync({
    payload,
    secret,
    timestamp: t,
    cryptoProvider: Stripe.createSubtleCryptoProvider(),
  });
}

const baseInput = {
  checkout_session_id: 'sess-1',
  store_id: 'store-1',
  currency: 'MXN',
  amount_total: 90630,
  email: 'buyer@test.dev',
  lines: [
    { title: 'Playera', quantity: 2, total_amount: 62820 },
    { title: 'Guía', quantity: 1, total_amount: 17910 },
  ],
  shipping_amount: 9900,
  success_url: 'https://shop.test/ok',
  cancel_url: 'https://shop.test/no',
  expires_at: new Date('2026-01-01T00:15:00Z'),
  idempotency_key: 'sess-1',
};

describe('refunds', () => {
  it.each([
    ['succeeded', 'succeeded'],
    ['failed', 'failed'],
    ['canceled', 'failed'],
    ['pending', 'pending'],
    ['requires_action', 'pending'],
  ])(
    'maps Stripe %s to %s without treating pending money as returned',
    async (status, expected) => {
      const network = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ id: 're_test', status }));
      const adapter = stripePayments({ secretKey: 'sk_test_unused', fetch: network });
      expect(
        await adapter.refund({
          provider_payment_id: 'pi_test',
          amount: 5000,
          reason: 'Customer return',
          idempotency_key: 'refund-attempt',
        }),
      ).toEqual({ provider_refund_id: 're_test', status: expected });
      const [url, init] = network.mock.calls[0] ?? [];
      expect(url).toBe('https://api.stripe.com/v1/refunds');
      expect(new Headers(init?.headers).get('idempotency-key')).toBe('refund-attempt');
      expect(new URLSearchParams(String(init?.body)).get('payment_intent')).toBe('pi_test');
    },
  );
});

describe('toStripeForm', () => {
  it('encodes nested objects and arrays', () => {
    const form = toStripeForm({ a: 1, b: { c: 'x', d: [{ e: true }] }, skip: undefined });
    expect(form.toString()).toBe('a=1&b%5Bc%5D=x&b%5Bd%5D%5B0%5D%5Be%5D=true');
  });
});

describe('checkoutLineItems', () => {
  it('sends discounted line totals so Stripe matches Sellbase exactly', () => {
    const items = checkoutLineItems(baseInput) as {
      price_data: { unit_amount: number; product_data: { name: string } };
    }[];
    expect(items.map((i) => i.price_data.unit_amount)).toEqual([62820, 17910]);
    expect(items[0]?.price_data.product_data.name).toBe('Playera × 2');
  });

  it('adds exclusive tax as its own line', () => {
    const items = checkoutLineItems({ ...baseInput, amount_total: 90630 + 825 });
    expect(items).toHaveLength(3);
  });
});

describe('verifyStripeSignature', () => {
  const secret = 'whsec_test';
  const payload = '{"id":"evt_1"}';

  it('accepts a valid signature', async () => {
    await expect(
      verifyStripeSignature(payload, await sign(payload, secret, 1000), secret, 1100),
    ).resolves.toBeUndefined();
  });

  it('rejects tampering, wrong secrets and old timestamps', async () => {
    const header = await sign(payload, secret, 1000);
    await expect(verifyStripeSignature('{"id":"evt_2"}', header, secret, 1000)).rejects.toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
    await expect(verifyStripeSignature(payload, header, 'whsec_other', 1000)).rejects.toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
    await expect(verifyStripeSignature(payload, header, secret, 2000)).rejects.toThrow('tolerance');
    await expect(verifyStripeSignature(payload, 'garbage', secret, 1000)).rejects.toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
  });

  it('accepts the five-minute boundary and rejects signatures one second older', async () => {
    const header = await sign(payload, secret, 1000);
    await expect(verifyStripeSignature(payload, header, secret, 1300)).resolves.toBeUndefined();
    await expect(verifyStripeSignature(payload, header, secret, 1301)).rejects.toThrow('tolerance');
  });

  it("uses Stripe's age policy when the signing clock is ahead of the receiver", async () => {
    const header = await sign(payload, secret, 1400);
    await expect(verifyStripeSignature(payload, header, secret, 1000)).resolves.toBeUndefined();
  });

  it.each([true, false])(
    'accepts either rotated secret with the valid signature first: %s',
    async (first) => {
      const current = await sign(payload, secret, 1000);
      const previous = await sign(payload, 'whsec_previous', 1000);
      const headers = first ? [current, previous] : [previous, current];
      const header = `${headers[0]},${headers[1]?.split(',').find((part) => part.startsWith('v1='))},v0=ignored`;
      await expect(verifyStripeSignature(payload, header, secret, 1000)).resolves.toBeUndefined();
      await expect(
        verifyStripeSignature(payload, header, 'whsec_previous', 1000),
      ).resolves.toBeUndefined();
    },
  );
});

describe('Stripe raw webhook verification', () => {
  const secret = 'whsec_fixture_only';
  const now = new Date('2026-01-01T00:00:00Z');
  const timestamp = Math.floor(now.getTime() / 1000);
  const event = {
    id: 'evt_raw_checkout',
    object: 'event',
    type: 'checkout.session.completed',
    livemode: false,
    data: {
      object: {
        id: 'cs_raw_checkout',
        payment_status: 'paid',
        amount_total: 2500,
        currency: 'usd',
        payment_intent: 'pi_raw_checkout',
        metadata: { sellbase_checkout_session_id: 'checkout-raw', note: 'Café ☕' },
      },
    },
  };
  const payload = JSON.stringify(event, null, 2) + '\n';
  const adapter = stripePayments({ secretKey: 'sk_test_unused', now: () => now });
  const request = (body: string, signature: string) =>
    new Request('https://shop.test/stripe', {
      method: 'POST',
      headers: { 'stripe-signature': signature },
      body,
    });

  it('verifies exact UTF-8 bytes and maps the event without an API request', async () => {
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network forbidden'));
    try {
      const verified = await adapter.verifyWebhook(
        request(payload, await sign(payload, secret, timestamp)),
        secret,
      );
      expect(verified).toEqual({
        id: event.id,
        type: event.type,
        livemode: false,
        data: event.data,
      });
      expect(adapter.mapEvent(verified)).toMatchObject({
        type: 'checkout.paid',
        checkout_session_id: 'checkout-raw',
        amount: 2500,
        currency: 'USD',
      });
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
  });

  it('rejects a JSON-equivalent body after its original whitespace was changed', async () => {
    const signature = await sign(payload, secret, timestamp);
    await expect(
      adapter.verifyWebhook(request(JSON.stringify(event), signature), secret),
    ).rejects.toThrow(Stripe.errors.StripeSignatureVerificationError);
  });

  it('rejects signed malformed JSON before it can be mapped', async () => {
    const invalid = '{"id":';
    await expect(
      adapter.verifyWebhook(request(invalid, await sign(invalid, secret, timestamp)), secret),
    ).rejects.toThrow(SyntaxError);
  });
});

describe('stripePayments', () => {
  const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      body: String(init.body ?? ''),
      headers: init.headers as Record<string, string>,
    });
    return new Response(
      JSON.stringify({
        id: 'cs_test_1',
        url: 'https://checkout.stripe.com/c/pay/cs_test_1',
        amount_total: 90630,
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  const adapter = stripePayments({
    secretKey: 'sk_test_x',
    fetch: fakeFetch,
    now: () => new Date('2026-01-01T00:00:00Z'),
  });

  it('creates a redirect checkout with metadata, shipping and a 31 minute minimum expiry', async () => {
    const result = await adapter.createCheckout(baseInput);
    expect(result).toEqual({
      mode: 'redirect',
      provider_session_id: 'cs_test_1',
      url: 'https://checkout.stripe.com/c/pay/cs_test_1',
    });
    const form = new URLSearchParams(calls[0]?.body);
    expect(form.get('metadata[sellbase_checkout_session_id]')).toBe('sess-1');
    expect(form.get('shipping_options[0][shipping_rate_data][fixed_amount][amount]')).toBe('9900');
    expect(form.get('payment_method_types[0]')).toBe('card');
    expect(form.get('payment_intent_data[receipt_email]')).toBe('buyer@test.dev');
    expect(Number(form.get('expires_at'))).toBe(Date.parse('2026-01-01T00:31:00Z') / 1000);
    expect(calls[0]?.headers['idempotency-key']).toBe('sess-1');
  });

  it('omits the receipt email when a checkout has no customer email', async () => {
    calls.length = 0;
    await adapter.createCheckout({ ...baseInput, email: '' });
    const form = new URLSearchParams(calls[0]?.body);
    expect(form.has('payment_intent_data[receipt_email]')).toBe(false);
  });

  it('maps checkout events', () => {
    const object = {
      id: 'cs_1',
      payment_status: 'paid',
      amount_total: 90630,
      currency: 'mxn',
      payment_intent: 'pi_1',
      client_reference_id: 'sess-1',
      metadata: { sellbase_checkout_session_id: 'sess-1' },
      payment_method_types: ['card'],
    };
    expect(
      adapter.mapEvent({ id: 'evt_1', type: 'checkout.session.completed', data: { object } }),
    ).toMatchObject({
      type: 'checkout.paid',
      checkout_session_id: 'sess-1',
      provider_payment_id: 'pi_1',
      amount: 90630,
      currency: 'MXN',
      method: 'card',
    });
    expect(
      adapter.mapEvent({
        id: 'evt_2',
        type: 'checkout.session.completed',
        data: { object: { ...object, payment_status: 'unpaid', payment_method_types: ['oxxo'] } },
      }),
    ).toMatchObject({ type: 'checkout.pending', method: 'oxxo' });
    expect(
      adapter.mapEvent({
        id: 'evt_3',
        type: 'checkout.session.expired',
        data: { object: { ...object, payment_status: 'unpaid' } },
      }),
    ).toMatchObject({ type: 'checkout.expired' });
    expect(
      adapter.mapEvent({
        id: 'evt_3b',
        type: 'checkout.session.async_payment_failed',
        data: { object: { ...object, payment_status: 'unpaid' } },
      }),
    ).toMatchObject({ type: 'payment.failed', checkout_session_id: 'sess-1' });
    expect(
      adapter.mapEvent({
        id: 'evt_3c',
        type: 'checkout.session.async_payment_succeeded',
        data: { object },
      }),
    ).toMatchObject({ type: 'checkout.paid', checkout_session_id: 'sess-1' });
    expect(
      adapter.mapEvent({ id: 'evt_4', type: 'charge.succeeded', data: { object } }),
    ).toBeNull();
    expect(
      adapter.mapEvent({
        id: 'evt_5',
        type: 'checkout.session.completed',
        data: { object: { ...object, metadata: {}, client_reference_id: null } },
      }),
    ).toBeNull();
  });

  it('maps balance payments on existing orders', () => {
    const object = {
      id: 'cs_2',
      payment_status: 'paid',
      amount_total: 50000,
      currency: 'mxn',
      payment_intent: 'pi_2',
      client_reference_id: 'order-1',
      metadata: { sellbase_order_id: 'order-1', sellbase_payment_kind: 'balance' },
      payment_method_types: ['card'],
    };
    expect(
      adapter.mapEvent({ id: 'evt_6', type: 'checkout.session.completed', data: { object } }),
    ).toMatchObject({
      type: 'order.balance_paid',
      order_id: 'order-1',
      provider_session_id: 'cs_2',
      amount: 50000,
      currency: 'MXN',
    });
    expect(
      adapter.mapEvent({
        id: 'evt_7',
        type: 'checkout.session.expired',
        data: { object: { ...object, payment_status: 'unpaid' } },
      }),
    ).toBeNull();
  });
});

describe('Stripe Checkout webhook field validation', () => {
  const adapter = stripePayments({ secretKey: 'sk_test_unused' });
  const object = {
    id: 'cs_validated',
    payment_status: 'paid',
    amount_total: 2500,
    currency: 'usd',
    payment_intent: 'pi_validated',
    metadata: { sellbase_checkout_session_id: 'checkout-validated' },
  };
  const event = (fields: Record<string, unknown> = {}, type = 'checkout.session.completed') => ({
    id: 'evt_validated',
    type,
    data: { object: { ...object, ...fields } },
  });

  it.each([
    { name: 'missing status', fields: { payment_status: undefined } },
    { name: 'unknown status', fields: { payment_status: 'unknown' } },
    { name: 'missing session ID', fields: { id: undefined } },
    { name: 'missing amount', fields: { amount_total: undefined } },
    { name: 'string amount', fields: { amount_total: '2500' } },
    { name: 'negative amount', fields: { amount_total: -1 } },
    { name: 'fractional amount', fields: { amount_total: 1.5 } },
    { name: 'unsafe amount', fields: { amount_total: Number.MAX_SAFE_INTEGER + 1 } },
    { name: 'missing currency', fields: { currency: null } },
    { name: 'invalid currency', fields: { currency: 'US' } },
    { name: 'missing positive payment ID', fields: { payment_intent: null } },
    { name: 'another Stripe object ID', fields: { payment_intent: 'cs_validated' } },
    { name: 'incomplete PaymentIntent ID', fields: { payment_intent: 'pi_' } },
    { name: 'PaymentIntent ID whitespace', fields: { payment_intent: 'pi_validated\n' } },
    { name: 'client secret instead of ID', fields: { payment_intent: 'pi_validated_secret_test' } },
    { name: 'nonzero free payment', fields: { payment_status: 'no_payment_required' } },
  ])('rejects $name before mapping a payment', ({ fields }) => {
    expect(() => adapter.mapEvent(event(fields))).toThrow();
  });

  it('requires paid status on asynchronous success', () => {
    expect(() =>
      adapter.mapEvent(
        event({ payment_status: 'unpaid' }, 'checkout.session.async_payment_succeeded'),
      ),
    ).toThrow();
  });

  it.each(['checkout.session.async_payment_failed', 'checkout.session.expired'])(
    'rejects %s with paid status before it can release a reservation',
    (type) => {
      expect(() => adapter.mapEvent(event({}, type))).toThrow();
    },
  );

  it('maps a zero-value no-payment-required completion without a PaymentIntent', () => {
    expect(
      adapter.mapEvent(
        event({ payment_status: 'no_payment_required', amount_total: 0, payment_intent: null }),
      ),
    ).toMatchObject({
      type: 'checkout.paid',
      amount: 0,
      currency: 'USD',
      provider_payment_id: object.id,
    });
  });

  it('ignores unrelated and unsupported event types before inspecting their data', () => {
    for (const type of ['charge.succeeded', 'checkout.session.future_event']) {
      expect(adapter.mapEvent({ id: 'evt_ignored', type, data: null })).toBeNull();
    }
  });

  it.each(['setup', 'subscription'])(
    'ignores unrelated %s sessions before validating payment fields',
    (mode) => {
      expect(
        adapter.mapEvent(
          event({
            mode,
            metadata: {},
            client_reference_id: null,
            amount_total: null,
            currency: null,
            payment_intent: null,
            payment_status: 'no_payment_required',
          }),
        ),
      ).toBeNull();
    },
  );

  it('still rejects malformed payment fields when metadata claims Sellbase ownership', () => {
    expect(() =>
      adapter.mapEvent(
        event({
          metadata: { sellbase_checkout_session_id: 'checkout-validated' },
          client_reference_id: null,
          amount_total: null,
          currency: null,
          payment_intent: null,
          payment_status: 'no_payment_required',
        }),
      ),
    ).toThrow();
  });
});

describe('live mode helpers', () => {
  function mockStripe(routes: Record<string, (body: URLSearchParams) => unknown>) {
    const calls: { method: string; path: string; body: URLSearchParams; version: string }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const path = url.replace('https://api.stripe.com/v1', '');
      const method = init.method ?? 'GET';
      const body = new URLSearchParams(String(init.body ?? ''));
      calls.push({
        method,
        path,
        body,
        version: (init.headers as Record<string, string>)['stripe-version'] ?? '',
      });
      const handler = routes[`${method} ${path}`];
      if (!handler)
        return new Response(JSON.stringify({ error: { message: 'no route' } }), { status: 404 });
      return new Response(JSON.stringify(handler(body)), { status: 200 });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  it('reads the account, knows its mode and pins the API version', async () => {
    const { calls, fetchImpl } = mockStripe({
      'GET /account': () => ({
        id: 'acct_1',
        country: 'MX',
        default_currency: 'mxn',
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: true,
        business_profile: { name: 'Tienda Real' },
      }),
    });
    const live = stripePayments({ secretKey: 'sk_live_abc', fetch: fetchImpl });
    expect(live.mode?.()).toBe('live');
    expect(await live.account?.()).toMatchObject({
      name: 'Tienda Real',
      default_currency: 'MXN',
      mode: 'live',
      charges_enabled: false,
    });
    expect((await live.test()).message).toContain('live charges are not enabled');
    expect(calls[0]?.version).toBe('2024-06-20');
    expect(stripePayments({ secretKey: 'rk_test_x', fetch: fetchImpl }).mode?.()).toBe('test');
  });

  it('creates the webhook endpoint, or replaces it when the secret is lost', async () => {
    const url = 'https://p.supabase.co/functions/v1/sellbase-webhooks/stripe';
    let endpoints: { id: string; url: string }[] = [];
    const { calls, fetchImpl } = mockStripe({
      'GET /webhook_endpoints?limit=100': () => ({ data: endpoints }),
      'POST /webhook_endpoints': (b) => {
        endpoints = [{ id: 'we_2', url: b.get('url') ?? '' }];
        return { id: 'we_2', secret: 'whsec_new' };
      },
      'DELETE /webhook_endpoints/we_1': () => ({ deleted: true }),
      'POST /webhook_endpoints/we_2': () => ({ id: 'we_2' }),
    });
    const stripe = stripePayments({ secretKey: 'sk_live_abc', fetch: fetchImpl });

    endpoints = [{ id: 'we_1', url }];
    expect(await stripe.ensureWebhook?.(url, { haveSecret: false })).toEqual({
      endpoint_id: 'we_2',
      secret: 'whsec_new',
      created: true,
    });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toContain('DELETE /webhook_endpoints/we_1');
    const created = calls.find((c) => c.method === 'POST' && c.path === '/webhook_endpoints');
    expect(created?.body.getAll('enabled_events[0]')).toEqual(['checkout.session.completed']);
    expect(created?.body.get('api_version')).toBe('2024-06-20');

    expect(await stripe.ensureWebhook?.(url, { haveSecret: true })).toEqual({
      endpoint_id: 'we_2',
      secret: null,
      created: false,
    });
  });

  it('maps a paid live check and tags its checkout', async () => {
    const stripe = stripePayments({ secretKey: 'sk_live_abc' });
    const mapped = stripe.mapEvent({
      id: 'evt_1',
      type: 'checkout.session.completed',
      livemode: true,
      data: {
        object: {
          id: 'cs_1',
          payment_status: 'paid',
          amount_total: 1000,
          currency: 'mxn',
          payment_intent: 'pi_1',
          client_reference_id: 'chk-1',
          metadata: { sellbase_payment_kind: 'live_check', sellbase_live_check_id: 'chk-1' },
        },
      },
    });
    expect(mapped).toEqual({
      type: 'live_check.paid',
      provider_event_id: 'evt_1',
      live_check_id: 'chk-1',
      provider_payment_id: 'pi_1',
      amount: 1000,
      currency: 'MXN',
    });
  });
});

describe('Stripe inventory expiry confirmation', () => {
  const input = {
    provider_session_id: 'cs_limited',
    checkout_session_id: 'checkout-limited',
    store_id: 'store-limited',
  };
  const state = (status: string, payment_status = 'unpaid') => ({
    id: input.provider_session_id,
    status,
    payment_status,
    metadata: {
      sellbase_checkout_session_id: input.checkout_session_id,
      sellbase_store_id: input.store_id,
    },
  });
  function mock(responses: (unknown | Error)[]) {
    const calls: { url: string; method: string; key: string | null }[] = [];
    const adapter = stripePayments({
      secretKey: 'sk_test_x',
      fetch: (async (url, init) => {
        calls.push({
          url: String(url),
          method: init?.method ?? 'GET',
          key: new Headers(init?.headers).get('idempotency-key'),
        });
        const value = responses.shift();
        if (value instanceof Error) throw value;
        if (value instanceof Response) return value;
        if (!value) throw new Error('Unexpected provider request');
        return Response.json(value);
      }) as typeof fetch,
    });
    return { adapter, calls };
  }

  it('explicitly expires an open Stripe session before authorizing release', async () => {
    const { adapter, calls } = mock([state('open'), state('expired')]);
    await expect(adapter.expireCheckout?.(input)).resolves.toBe('expired');
    expect(calls).toEqual([
      { url: 'https://api.stripe.com/v1/checkout/sessions/cs_limited', method: 'GET', key: null },
      {
        url: 'https://api.stripe.com/v1/checkout/sessions/cs_limited/expire',
        method: 'POST',
        key: 'expire-checkout-limited',
      },
    ]);
  });

  it.each(['paid', 'unpaid', 'no_payment_required'])(
    'retains a completed session (%s) for its payment webhook without expiring it',
    async (paymentStatus) => {
      const { adapter, calls } = mock([state('complete', paymentStatus)]);
      await expect(adapter.expireCheckout?.(input)).resolves.toBe('complete');
      expect(calls).toHaveLength(1);
    },
  );

  it.each(['open', 'expired'])('can expire a zero-amount checkout that is %s', async (status) => {
    const { adapter } = mock([
      state(status, 'no_payment_required'),
      state('expired', 'no_payment_required'),
    ]);
    await expect(adapter.expireCheckout?.(input)).resolves.toBe('expired');
  });

  it('accepts a previously expired session without another expire request', async () => {
    const { adapter, calls } = mock([state('expired')]);
    await expect(adapter.expireCheckout?.(input)).resolves.toBe('expired');
    expect(calls).toHaveLength(1);
  });

  it.each(['paid', 'unpaid'])(
    'retains the hold when completion (%s) wins the expire race',
    async (paymentStatus) => {
      const { adapter } = mock([
        state('open'),
        Response.json({ error: { message: 'Session is not open' } }, { status: 400 }),
        state('complete', paymentStatus),
      ]);
      await expect(adapter.expireCheckout?.(input)).resolves.toBe('complete');
    },
  );

  it('requires retrieval confirmation after losing the expire response', async () => {
    const { adapter, calls } = mock([state('open'), new Error('response lost'), state('expired')]);
    await expect(adapter.expireCheckout?.(input)).resolves.toBe('expired');
    expect(calls.map((call) => call.method)).toEqual(['GET', 'POST', 'GET']);
  });

  it('does not authorize release when the session is still open after an error', async () => {
    const { adapter } = mock([state('open'), new Error('timeout'), state('open')]);
    await expect(adapter.expireCheckout?.(input)).resolves.toBe('open');
  });

  it.each(['GET', 'POST'])('bounds a stalled %s and leaves the outcome unknown', async (method) => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const adapter = stripePayments({
        secretKey: 'sk_test_x',
        fetch: (async (_url, init) => {
          calls.push(init?.method ?? 'GET');
          if (method === 'POST' && init?.method === 'GET') return Response.json(state('open'));
          const signal = init?.signal;
          if (!signal) throw new Error('Expiry requests must have a cancellation signal');
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }) as typeof fetch,
      });
      const rejected = expect(adapter.expireCheckout?.(input)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(5_000);
      await rejected;
      expect(calls).toEqual(method === 'POST' ? ['GET', 'POST'] : ['GET']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('respects an exhausted jobs budget before making any provider request', async () => {
    const { adapter, calls } = mock([state('expired')]);
    const budget = new AbortController();
    budget.abort();
    await expect(adapter.expireCheckout?.({ ...input, signal: budget.signal })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it.each([404, 401, 429, 500])('does not treat HTTP %s as expiry', async (status) => {
    const { adapter, calls } = mock([
      Response.json({ error: { message: 'Provider request failed' } }, { status }),
    ]);
    await expect(adapter.expireCheckout?.(input)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('keeps an ambiguous expire result ambiguous if the follow-up lookup also fails', async () => {
    const { adapter } = mock([state('open'), new Error('timeout'), new Error('offline')]);
    await expect(adapter.expireCheckout?.(input)).rejects.toThrow('offline');
  });

  it.each([
    { ...state('expired'), id: 'cs_another' },
    { ...state('expired'), metadata: { sellbase_checkout_session_id: 'another' } },
    { ...state('expired'), metadata: { ...state('expired').metadata, sellbase_store_id: 'other' } },
    state('expired', 'paid'),
    state('unknown'),
    { id: input.provider_session_id },
  ])('rejects mismatched or incomplete evidence %#', async (value) => {
    const { adapter } = mock([value]);
    await expect(adapter.expireCheckout?.(input)).rejects.toThrow();
  });
});
