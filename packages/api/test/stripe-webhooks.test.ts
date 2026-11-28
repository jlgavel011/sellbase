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

async function checkout() {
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
  const amount = store.payments.created.at(-1)?.amount_total;
  expect(amount).toBeGreaterThan(0);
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
  return { store, id, amount, network, event, state };
}

function send(store: TestStore, payload: string, signature: string) {
  return store.webhooks.request('/sellbase-webhooks/stripe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': signature },
    body: payload,
  });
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
});
