import { randomUUID } from 'node:crypto';
import { stripePayments } from '@sellbase/adapters';
import Stripe from 'stripe';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createTestStore, sql, type TestStore } from './helpers.js';

// Real Stripe signature verification and event mapping against the test database.
// Checkout creation is the shared fake provider; no Stripe API requests are allowed.
const secret = 'whsec_test';
const receivedAt = new Date('2026-01-01T00:00:00Z');
const timestamp = Math.floor(receivedAt.getTime() / 1000);
const cryptoProvider = Stripe.createSubtleCryptoProvider();

function sign(payload: string, signingSecret = secret, at = timestamp) {
  return Stripe.webhooks.generateTestHeaderStringAsync({
    payload,
    secret: signingSecret,
    timestamp: at,
    cryptoProvider,
  });
}

async function checkout(options: { deposit?: boolean } = {}) {
  const store = await createTestStore();
  const token = await store.token();
  const product = await store.request('POST', '/products', {
    token,
    body: {
      type: 'physical',
      title: 'Café ☕',
      status: 'active',
      variants: [{ price_amount: 15000, inventory: { on_hand: 1, policy: 'deny' } }],
    },
  });
  expect(product.status).toBe(200);
  const variantId = product.body.variants[0].id as string;
  const cart = await store.request('POST', '/storefront/carts', { body: {} });
  await store.request('POST', `/storefront/carts/${cart.body.token}/items`, {
    body: { variant_id: variantId, quantity: 1 },
  });
  const result = await store.request('POST', '/storefront/checkout', {
    body: {
      cart_token: cart.body.token,
      email: 'buyer@test.dev',
      shipping_rate_id: 'manual:flat',
      shipping_address: { line1: 'A', city: 'B', postal_code: '1', country: 'MX' },
      success_url: 'https://shop.test/thanks',
      cancel_url: 'https://shop.test/cart',
    },
  });
  expect(result.status).toBe(200);
  const id = result.body.checkout_session_id as string;
  const fullAmount = store.payments.created.at(-1)?.amount_total;
  expect(fullAmount).toBeGreaterThan(0);
  if (fullAmount === undefined) throw new Error('Missing checkout amount');
  const amount = options.deposit ? Math.floor(fullAmount / 2) : fullAmount;
  if (options.deposit) {
    // Isolate the webhook invariant with a stored deposit snapshot. The full
    // service/cart deposit flow is covered separately by deposits.test.ts.
    await sql`update sellbase.checkout_sessions set amount_total = ${amount}, pay_mode = 'deposit' where id = ${id}`;
  }
  const network = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new Error('Stripe API requests forbidden'));
  const adapter = stripePayments({
    secretKey: 'sk_test_unused',
    fetch: network,
    now: () => receivedAt,
  });
  store.deps.payments = async () => adapter;

  const event = (eventId = `evt_${randomUUID()}`, paymentStatus = 'paid') => ({
    id: eventId,
    object: 'event',
    type: 'checkout.session.completed',
    api_version: '2024-06-20',
    livemode: false,
    created: timestamp,
    data: {
      object: {
        id: `cs_test_${id}`,
        object: 'checkout.session',
        status: 'complete',
        payment_status: paymentStatus,
        amount_total: amount,
        currency: 'mxn',
        payment_intent: `pi_test_${id}`,
        client_reference_id: id,
        payment_method_types: ['card'],
        metadata: {
          sellbase_checkout_session_id: id,
          sellbase_store_id: store.storeId,
          note: 'Café ☕',
        },
      },
    },
  });
  const state = async () => {
    const [inventory] =
      await sql`select on_hand, reserved from sellbase.inventory_levels where variant_id = ${variantId}`;
    const orders = await sql`select id from sellbase.orders where checkout_session_id = ${id}`;
    return { inventory, orders };
  };
  return { store, token, id, amount, fullAmount, network, event, state };
}

function send(store: TestStore, payload: string, signature: string) {
  return store.webhooks.request('/sellbase-webhooks/stripe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': signature },
    body: payload,
  });
}

async function sendSigned(store: TestStore, event: unknown) {
  const payload = JSON.stringify(event);
  return send(store, payload, await sign(payload));
}

async function receipt(eventId: string) {
  return sql`select event_id from sellbase.processed_webhooks where provider = 'stripe' and event_id = ${eventId}`;
}

async function providerState(id: string) {
  const [session] = await sql`
    select status, provider_status, provider_session_id, provider_checked_at
      from sellbase.checkout_sessions where id = ${id}`;
  return session;
}

async function issueBalanceLink(
  fixture: { store: TestStore; token: string },
  orderId: string,
  options: { amount?: number; sessionId?: string; issuedAt?: Date } = {},
) {
  const { store, token } = fixture;
  const sessionId = options.sessionId ?? `cs_balance_${randomUUID()}`;
  const originalPayments = store.deps.payments;
  const originalNow = store.deps.now;
  store.deps.payments = async () => ({
    ...store.payments.adapter,
    async createCheckout(input) {
      const result = await store.payments.adapter.createCheckout(input);
      return { ...result, provider_session_id: sessionId };
    },
  });
  const issuedAt = options.issuedAt;
  if (issuedAt) store.deps.now = () => issuedAt;
  try {
    const response = await store.request('POST', `/orders/${orderId}/payment-link`, {
      token,
      body: {
        ...(options.amount !== undefined ? { amount: options.amount } : {}),
        success_url: 'https://shop.test/thanks',
      },
    });
    return { ...response, sessionId };
  } finally {
    store.deps.payments = originalPayments;
    store.deps.now = originalNow;
  }
}

async function unpaidOrder(store: TestStore, amount: number) {
  const [order] = await sql<{ id: string }[]>`
    insert into sellbase.orders
      (store_id, number, email, currency, subtotal_amount, total_amount)
    values
      (${store.storeId}, sellbase.next_order_number(${store.storeId}),
       'balance@test.dev', 'MXN', ${amount}, ${amount})
    returning id`;
  if (!order) throw new Error('Missing unpaid order');
  return order.id;
}

async function balanceCheckout(options: { amount?: number; issuedAt?: Date } = {}) {
  const fixture = await checkout({ deposit: true });
  expect((await sendSigned(fixture.store, fixture.event())).status).toBe(200);
  const [order] = await sql<{ id: string }[]>`
    select id from sellbase.orders where checkout_session_id = ${fixture.id}`;
  if (!order) throw new Error('Missing deposit order');
  const amount = options.amount ?? fixture.fullAmount - fixture.amount;
  const link = await issueBalanceLink(fixture, order.id, { ...options, amount });
  expect(link.status, JSON.stringify(link.body)).toBe(200);
  const paymentId = `pi_balance_${randomUUID()}`;
  const event = (eventId = `evt_${randomUUID()}`) => ({
    ...fixture.event(eventId),
    data: {
      object: {
        ...fixture.event(eventId).data.object,
        id: link.sessionId,
        amount_total: amount,
        payment_intent: paymentId,
        client_reference_id: order.id,
        metadata: {
          sellbase_payment_kind: 'balance',
          sellbase_order_id: order.id,
          sellbase_store_id: fixture.store.storeId,
        },
      },
    },
  });
  const state = async () => {
    const [row] = await sql`
      select amount_paid::int, amount_refunded::int, payment_status
        from sellbase.orders where id = ${order.id}`;
    const payments = await sql`
      select id from sellbase.payments where order_id = ${order.id} and kind = 'balance' order by id`;
    const timeline = await sql`
      select id, type from sellbase.order_events where order_id = ${order.id} order by id`;
    const events = await sql`
      select id, type from sellbase.events where entity_id = ${order.id} order by id`;
    return { order: row, payments, timeline, events };
  };
  return { ...fixture, link, orderId: order.id, balanceEvent: event, balanceState: state };
}

afterAll(async () => {
  await sql.end();
});

describe('Stripe-signed webhook route', () => {
  it('rejects missing, stale, wrong-secret and mutated signatures before any order or event receipt', async () => {
    const fixture = await checkout();
    const event = fixture.event();
    const payload = JSON.stringify(event, null, 2) + '\n';
    const signature = await sign(payload);
    for (const [body, header] of [
      [payload, ''],
      [payload, await sign(payload, secret, timestamp - 301)],
      [payload, await sign(payload, 'whsec_wrong')],
      [payload.replace('Café', 'Changed'), signature],
      [JSON.stringify(event), signature],
    ]) {
      const response = await send(fixture.store, body ?? '', header ?? '');
      expect(response.status).toBe(401);
      const error = await response.text();
      expect(error).not.toContain(secret);
      expect(error).not.toContain('Café');
    }
    const receipts =
      await sql`select event_id from sellbase.processed_webhooks where provider = 'stripe' and event_id = ${event.id}`;
    expect(receipts).toHaveLength(0);
    expect(await fixture.state()).toEqual({ inventory: { on_hand: 1, reserved: 1 }, orders: [] });
    expect(fixture.network).not.toHaveBeenCalled();
  });

  it('accepts raw UTF-8 with multiple signatures and processes repeated delivery exactly once', async () => {
    const fixture = await checkout();
    const event = fixture.event();
    const payload = JSON.stringify(event, null, 2) + '\n';
    const valid = await sign(payload);
    const previous = await sign(payload, 'whsec_previous');
    const signature = `${previous},${valid.split(',').find((part) => part.startsWith('v1='))}`;
    const first = await send(fixture.store, payload, signature);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ outcome: 'order_placed' });
    const replay = await send(fixture.store, payload, signature);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ outcome: 'duplicate' });
    const state = await fixture.state();
    expect(state.orders).toHaveLength(1);
    expect(state.inventory).toEqual({ on_hand: 0, reserved: 0 });
    const [order] =
      await sql`select total_amount::int, amount_paid::int, currency::text from sellbase.orders where checkout_session_id = ${fixture.id}`;
    expect(order).toEqual({
      total_amount: fixture.amount,
      amount_paid: fixture.amount,
      currency: 'MXN',
    });
    const payments =
      await sql`select id from sellbase.payments where order_id = ${state.orders[0]?.id}`;
    expect(payments).toHaveLength(1);
    expect(fixture.network).not.toHaveBeenCalled();
  });

  it('keeps an unpaid signed completion reserved until the signed payment success arrives', async () => {
    const fixture = await checkout();
    const pending = JSON.stringify(fixture.event(`evt_${randomUUID()}`, 'unpaid'));
    expect((await send(fixture.store, pending, await sign(pending))).status).toBe(200);
    expect(await fixture.state()).toEqual({ inventory: { on_hand: 1, reserved: 1 }, orders: [] });
    const paid = { ...fixture.event(), type: 'checkout.session.async_payment_succeeded' };
    const payload = JSON.stringify(paid);
    const response = await send(fixture.store, payload, await sign(payload));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: 'order_placed' });
    const state = await fixture.state();
    expect(state.orders).toHaveLength(1);
    expect(state.inventory).toEqual({ on_hand: 0, reserved: 0 });
    expect(fixture.network).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'underpayment', change: (amount: number) => ({ amount_total: amount - 1 }) },
    { name: 'overpayment', change: (amount: number) => ({ amount_total: amount + 1 }) },
    { name: 'currency mismatch', change: () => ({ currency: 'usd' }) },
  ])(
    'rolls back $name and accepts a corrected delivery with the same event ID',
    async ({ change }) => {
      const fixture = await checkout();
      const event = fixture.event();
      const before = await providerState(fixture.id);
      const invalid = {
        ...event,
        data: { object: { ...event.data.object, ...change(fixture.amount) } },
      };
      expect((await sendSigned(fixture.store, invalid)).status).toBe(400);
      expect(await receipt(event.id)).toHaveLength(0);
      expect(await providerState(fixture.id)).toEqual(before);
      expect(await fixture.state()).toEqual({ inventory: { on_hand: 1, reserved: 1 }, orders: [] });

      expect((await sendSigned(fixture.store, event)).status).toBe(200);
      const replay = await sendSigned(fixture.store, event);
      expect(await replay.json()).toMatchObject({ outcome: 'duplicate' });
      expect(await receipt(event.id)).toHaveLength(1);
      const state = await fixture.state();
      expect(state.orders).toHaveLength(1);
      expect(state.inventory).toEqual({ on_hand: 0, reserved: 0 });
      expect(fixture.network).not.toHaveBeenCalled();
    },
  );

  it('rejects a signed payment for another provider session without releasing its reservation', async () => {
    const fixture = await checkout();
    const event = fixture.event();
    event.data.object.id = 'cs_test_different';
    const before = await providerState(fixture.id);
    expect((await sendSigned(fixture.store, event)).status).toBe(400);
    expect(await receipt(event.id)).toHaveLength(0);
    expect(await providerState(fixture.id)).toEqual(before);
    expect(await fixture.state()).toEqual({ inventory: { on_hand: 1, reserved: 1 }, orders: [] });
  });

  it('rejects unsupported paid states even when the payload has a valid signature', async () => {
    const fixture = await checkout();
    const before = await providerState(fixture.id);
    for (const [type, paymentStatus] of [
      ['checkout.session.completed', 'unknown'],
      ['checkout.session.completed', 'no_payment_required'],
      ['checkout.session.async_payment_succeeded', 'unpaid'],
      ['checkout.session.async_payment_failed', 'paid'],
      ['checkout.session.expired', 'paid'],
    ]) {
      const event = { ...fixture.event(undefined, paymentStatus), type };
      expect((await sendSigned(fixture.store, event)).status).toBe(400);
      expect(await receipt(event.id)).toHaveLength(0);
    }
    expect(await providerState(fixture.id)).toEqual(before);
    expect(await fixture.state()).toEqual({ inventory: { on_hand: 1, reserved: 1 }, orders: [] });
  });

  it('acknowledges unrelated signed setup and subscription sessions without placing orders', async () => {
    const fixture = await checkout();
    const before = await providerState(fixture.id);
    for (const mode of ['setup', 'subscription']) {
      const event = fixture.event();
      const unrelated = {
        ...event,
        data: {
          object: {
            id: `cs_unrelated_${mode}`,
            mode,
            metadata: {},
            client_reference_id: null,
            amount_total: null,
            currency: null,
            payment_intent: null,
            payment_status: 'no_payment_required',
          },
        },
      };
      const response = await sendSigned(fixture.store, unrelated);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ outcome: 'ignored' });
      expect(await receipt(event.id)).toHaveLength(1);
    }
    expect(await providerState(fixture.id)).toEqual(before);
    expect(await fixture.state()).toEqual({ inventory: { on_hand: 1, reserved: 1 }, orders: [] });
  });

  it('validates the deposit charge while preserving the full order total', async () => {
    const fixture = await checkout({ deposit: true });
    expect((await sendSigned(fixture.store, fixture.event())).status).toBe(200);
    const [order] = await sql`
      select total_amount::int, amount_paid::int, payment_status from sellbase.orders
       where checkout_session_id = ${fixture.id}`;
    expect(order).toEqual({
      total_amount: fixture.fullAmount,
      amount_paid: fixture.amount,
      payment_status: 'partially_paid',
    });
  });

  it('processes concurrent success events once and tolerates later pending and expiry events', async () => {
    const fixture = await checkout();
    const success = { ...fixture.event(), type: 'checkout.session.async_payment_succeeded' };
    const responses = await Promise.all([
      sendSigned(fixture.store, success),
      sendSigned(fixture.store, fixture.event()),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect((await sendSigned(fixture.store, fixture.event(undefined, 'unpaid'))).status).toBe(200);
    expect(
      (
        await sendSigned(fixture.store, {
          ...fixture.event(undefined, 'unpaid'),
          type: 'checkout.session.expired',
        })
      ).status,
    ).toBe(200);
    const state = await fixture.state();
    expect(state.orders).toHaveLength(1);
    expect(state.inventory).toEqual({ on_hand: 0, reserved: 0 });
    const payments = await sql`
      select p.id from sellbase.payments p join sellbase.orders o on o.id = p.order_id
       where o.checkout_session_id = ${fixture.id}`;
    expect(payments).toHaveLength(1);
    expect(fixture.network).not.toHaveBeenCalled();
  });
});

describe('Stripe-signed balance payments', () => {
  it("rejects another store's order without committing a receipt or payment", async () => {
    const target = await balanceCheckout();
    const receiver = await checkout();
    const event = target.balanceEvent();
    event.data.object.metadata.sellbase_store_id = receiver.store.storeId;
    const before = await target.balanceState();
    expect((await sendSigned(receiver.store, event)).status).toBe(400);
    expect(await receipt(event.id)).toHaveLength(0);
    expect(await target.balanceState()).toEqual(before);
    expect(receiver.network).not.toHaveBeenCalled();
  });

  it('rolls back a currency mismatch and records the corrected payment only once', async () => {
    const fixture = await balanceCheckout();
    const event = fixture.balanceEvent();
    const before = await fixture.balanceState();
    const invalid = {
      ...event,
      data: { object: { ...event.data.object, currency: 'usd' } },
    };
    expect((await sendSigned(fixture.store, invalid)).status).toBe(400);
    expect(await receipt(event.id)).toHaveLength(0);
    expect(await fixture.balanceState()).toEqual(before);

    expect((await sendSigned(fixture.store, event)).status).toBe(200);
    expect((await sendSigned(fixture.store, fixture.balanceEvent())).status).toBe(200);
    const replay = await sendSigned(fixture.store, event);
    expect(await replay.json()).toMatchObject({ outcome: 'duplicate' });
    const state = await fixture.balanceState();
    expect(state.order).toEqual({
      amount_paid: fixture.fullAmount,
      amount_refunded: 0,
      payment_status: 'paid',
    });
    expect(state.payments).toHaveLength(1);
    expect(fixture.network).not.toHaveBeenCalled();
  });

  it('rejects an unissued session even when its signed amount and order metadata are valid', async () => {
    const fixture = await balanceCheckout();
    const event = fixture.balanceEvent();
    const invalid = { ...event, data: { object: { ...event.data.object, id: 'cs_unissued' } } };
    const before = await fixture.balanceState();
    expect((await sendSigned(fixture.store, invalid)).status).toBe(400);
    expect(await receipt(event.id)).toHaveLength(0);
    expect(await fixture.balanceState()).toEqual(before);
    // Reusing the event ID succeeds only after correcting the session identity.
    expect((await sendSigned(fixture.store, event)).status).toBe(200);
    expect(fixture.network).not.toHaveBeenCalled();
  });

  it('rejects assigning an issued session to another order in the same store', async () => {
    const fixture = await balanceCheckout();
    const otherOrderId = await unpaidOrder(fixture.store, fixture.fullAmount);
    const event = fixture.balanceEvent();
    event.data.object.metadata.sellbase_order_id = otherOrderId;
    event.data.object.client_reference_id = otherOrderId;
    const before = await fixture.balanceState();
    expect((await sendSigned(fixture.store, event)).status).toBe(400);
    expect(await receipt(event.id)).toHaveLength(0);
    expect(await fixture.balanceState()).toEqual(before);
    const [other] = await sql`
      select amount_paid from sellbase.orders where id = ${otherOrderId}`;
    expect(other?.amount_paid).toBe(0);
    expect(
      await sql`select id from sellbase.payments where order_id = ${otherOrderId}`,
    ).toHaveLength(0);
  });

  it.each([1, 0, -1])(
    'rejects the mismatched balance amount %s without retaining a receipt',
    async (amount) => {
      const fixture = await balanceCheckout();
      const event = fixture.balanceEvent();
      event.data.object.amount_total = amount;
      const before = await fixture.balanceState();
      expect((await sendSigned(fixture.store, event)).status).toBe(400);
      expect(await receipt(event.id)).toHaveLength(0);
      expect(await fixture.balanceState()).toEqual(before);
      expect(fixture.network).not.toHaveBeenCalled();
    },
  );

  it('consumes concurrent matching events once and rejects a different payment for that session', async () => {
    const fixture = await balanceCheckout();
    const first = fixture.balanceEvent();
    const repeatedPayment = fixture.balanceEvent();
    const responses = await Promise.all([
      sendSigned(fixture.store, first),
      sendSigned(fixture.store, repeatedPayment),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(await receipt(first.id)).toHaveLength(1);
    expect(await receipt(repeatedPayment.id)).toHaveLength(1);
    const before = await fixture.balanceState();
    expect(before.payments).toHaveLength(1);

    const conflicting = fixture.balanceEvent();
    conflicting.data.object.payment_intent = `pi_conflict_${randomUUID()}`;
    expect((await sendSigned(fixture.store, conflicting)).status).toBe(400);
    expect(await receipt(conflicting.id)).toHaveLength(0);
    expect(await fixture.balanceState()).toEqual(before);
    expect(await (await sendSigned(fixture.store, first)).json()).toMatchObject({
      outcome: 'duplicate',
    });
  });

  it('does not reuse a ledger payment for a different issued session on the same order', async () => {
    const fixture = await balanceCheckout();
    const second = await issueBalanceLink(fixture, fixture.orderId);
    expect(second.status).toBe(200);
    expect((await sendSigned(fixture.store, fixture.balanceEvent())).status).toBe(200);
    const before = await fixture.balanceState();
    const conflicting = fixture.balanceEvent();
    conflicting.data.object.id = second.sessionId;
    expect((await sendSigned(fixture.store, conflicting)).status).toBe(400);
    expect(await receipt(conflicting.id)).toHaveLength(0);
    expect(await fixture.balanceState()).toEqual(before);
  });

  it('does not reassign a provider payment ID when different orders complete concurrently', async () => {
    const first = await balanceCheckout();
    const second = await balanceCheckout();
    const firstEvent = first.balanceEvent();
    const secondEvent = second.balanceEvent();
    secondEvent.data.object.payment_intent = firstEvent.data.object.payment_intent;
    const responses = await Promise.all([
      sendSigned(first.store, firstEvent),
      sendSigned(second.store, secondEvent),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
    const states = await Promise.all([first.balanceState(), second.balanceState()]);
    expect(states.map((state) => state.payments.length).sort()).toEqual([0, 1]);
    expect(states.reduce((sum, state) => sum + Number(state.order?.amount_paid), 0)).toBe(
      first.fullAmount + second.amount,
    );
    expect((await receipt(firstEvent.id)).length + (await receipt(secondEvent.id)).length).toBe(1);
  });

  it('accepts late completion for a partial link and retains existing overpayment policy', async () => {
    const fixture = await balanceCheckout({
      amount: 1000,
      issuedAt: new Date(receivedAt.getTime() - 2 * 86_400_000),
    });
    expect(Date.parse(fixture.link.body.expires_at as string)).toBeLessThan(receivedAt.getTime());
    // Both valid links existed before either payment. Issued amounts remain the
    // authorization even when another payment later changes the outstanding balance.
    const fullBalanceLink = await issueBalanceLink(fixture, fixture.orderId);
    expect(fullBalanceLink.status).toBe(200);
    expect((await sendSigned(fixture.store, fixture.balanceEvent())).status).toBe(200);
    expect((await fixture.balanceState()).order).toMatchObject({
      amount_paid: fixture.amount + 1000,
      payment_status: 'partially_paid',
    });
    const later = fixture.balanceEvent();
    later.data.object.id = fullBalanceLink.sessionId;
    later.data.object.amount_total = fixture.fullAmount - fixture.amount;
    later.data.object.payment_intent = `pi_later_${randomUUID()}`;
    expect((await sendSigned(fixture.store, later)).status).toBe(200);
    const state = await fixture.balanceState();
    expect(state.order).toMatchObject({
      amount_paid: fixture.fullAmount + 1000,
      payment_status: 'paid',
    });
    expect(state.payments).toHaveLength(2);
    expect(fixture.network).not.toHaveBeenCalled();
  });

  it('fails a provider-session issuance collision without exposing a URL or changing the first link', async () => {
    const fixture = await balanceCheckout();
    const otherOrderId = await unpaidOrder(fixture.store, fixture.fullAmount);
    const before = await fixture.balanceState();
    const collision = await issueBalanceLink(fixture, otherOrderId, {
      sessionId: fixture.link.sessionId,
      amount: 1,
    });
    expect(collision.status).toBe(400);
    expect(collision.body.url).toBeUndefined();
    expect(await fixture.balanceState()).toEqual(before);
    expect(
      await sql`select id from sellbase.order_events where order_id = ${otherOrderId}`,
    ).toHaveLength(0);
    expect(
      await sql`select id from sellbase.audit_log where entity_id = ${otherOrderId}`,
    ).toHaveLength(0);
    // The original order, session and exact amount still complete successfully.
    expect((await sendSigned(fixture.store, fixture.balanceEvent())).status).toBe(200);
    const [other] = await sql`select amount_paid from sellbase.orders where id = ${otherOrderId}`;
    expect(other?.amount_paid).toBe(0);
  });

  it('cannot issue a link for an order belonging to another store', async () => {
    const fixture = await balanceCheckout();
    const receiver = await checkout();
    const before = await fixture.balanceState();
    const callsBefore = receiver.store.payments.created.length;
    const result = await issueBalanceLink(receiver, fixture.orderId);
    expect(result.status).toBe(404);
    expect(result.body.url).toBeUndefined();
    expect(receiver.store.payments.created).toHaveLength(callsBefore);
    expect(await fixture.balanceState()).toEqual(before);
  });
});
