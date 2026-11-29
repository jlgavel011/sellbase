import { DEFAULT_AGENT_SCOPES, sellbaseError, type RefundResult } from '@sellbase/core';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { runJobs } from '../src/index.js';
import { createTestStore, sendWebhook, sql } from './helpers.js';

async function paidOrder() {
  const store = await createTestStore();
  const token = await store.token([...DEFAULT_AGENT_SCOPES, 'refunds:write']);
  const product = await store.request('POST', '/products', {
    token,
    body: {
      type: 'physical',
      title: 'Refund fixture',
      status: 'active',
      variants: [{ price_amount: 10000, inventory: { on_hand: 1 } }],
    },
  });
  expect(product.status).toBe(200);
  const variantId = product.body.variants[0].id as string;
  const cart = await store.request('POST', '/storefront/carts', { body: {} });
  await store.request('POST', `/storefront/carts/${cart.body.token}/items`, {
    body: { variant_id: variantId, quantity: 1 },
  });
  const checkout = await store.request('POST', '/storefront/checkout', {
    body: {
      cart_token: cart.body.token,
      email: 'buyer@test.dev',
      shipping_rate_id: 'manual:flat',
      shipping_address: { line1: 'A', city: 'B', postal_code: '1', country: 'MX' },
      success_url: 'https://shop.test/thanks',
      cancel_url: 'https://shop.test/cart',
    },
  });
  expect(checkout.status).toBe(200);
  const amount = store.payments.created.at(-1)?.amount_total;
  const eventId = `evt_${crypto.randomUUID()}`;
  expect(
    (
      await sendWebhook(store, {
        id: eventId,
        data: {
          type: 'checkout.paid',
          provider_event_id: eventId,
          checkout_session_id: checkout.body.checkout_session_id,
          provider_payment_id: `pi_${crypto.randomUUID()}`,
          method: 'card',
          amount,
          currency: 'MXN',
          raw: {},
        },
      })
    ).status,
  ).toBe(200);
  const [order] = await sql<{ id: string }[]>`
    select id from sellbase.orders where checkout_session_id = ${checkout.body.checkout_session_id}`;
  if (!order) throw new Error('Expected a paid order');
  const id = order.id;
  const refund = (key = crypto.randomUUID()) =>
    store.request('POST', `/orders/${id}/refunds`, {
      token,
      headers: { 'idempotency-key': key },
      body: { amount: 5000, reason: 'Customer return', confirm: true },
    });
  const detail = async () => (await store.request('GET', `/orders/${id}`, { token })).body;
  const refundEvents = () => sql`
    select id from sellbase.events where entity_id = ${id} and type = 'refund.created'`;
  return { store, token, id, variantId, refund, detail, refundEvents };
}

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await sql.end();
});

describe('provider refund outcomes', () => {
  it('keeps a pending provider refund out of totals and notifications, and blocks another attempt', async () => {
    const fixture = await paidOrder();
    const provider = vi.spyOn(fixture.store.payments.adapter, 'refund').mockResolvedValue({
      provider_refund_id: 're_pending',
      status: 'pending',
    });
    const result = await fixture.refund();
    expect(result.status).toBe(409);
    expect(result.body.error.message).toContain('still processing');
    expect(result.body.error.hint).toContain('Reconcile');
    expect(await fixture.detail()).toMatchObject({
      amount_refunded: 0,
      payment_status: 'paid',
      refunds: [{ amount: 5000, status: 'pending' }],
    });
    expect((await fixture.refund()).status).toBe(409);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await fixture.refundEvents()).toHaveLength(0);
    await runJobs(fixture.store.deps, { storeId: fixture.store.storeId });
    expect(fixture.store.emails.some((mail) => mail.subject.includes('Reembolso'))).toBe(false);
  });

  it.each([
    new Error('Provider timeout containing sk_test_private and buyer@example.test'),
    sellbaseError('VALIDATION_ERROR', 'Provider body sk_test_private', 'buyer@example.test'),
  ])('keeps an ambiguous exception pending and sanitizes its response %#', async (error) => {
    const fixture = await paidOrder();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = vi.spyOn(fixture.store.payments.adapter, 'refund').mockRejectedValue(error);
    const key = crypto.randomUUID();
    const result = await fixture.refund(key);
    expect(result.status).toBe(500);
    expect(result.body.error.message).toBe('The refund outcome could not be confirmed.');
    expect(JSON.stringify(result.body)).not.toMatch(/sk_test_private|buyer@example\.test/);
    expect(logged).not.toHaveBeenCalled();
    expect(await fixture.detail()).toMatchObject({
      amount_refunded: 0,
      payment_status: 'paid',
      refunds: [{ amount: 5000, status: 'pending' }],
    });
    // The HTTP idempotency wrapper removes failed requests. The durable refund row
    // must still prevent this retry from creating a new provider idempotency key.
    expect((await fixture.refund(key)).status).toBe(409);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await fixture.refundEvents()).toHaveLength(0);
  });

  it('commits a provider-declared failure before returning an error, allowing a new attempt', async () => {
    const fixture = await paidOrder();
    const provider = vi
      .spyOn(fixture.store.payments.adapter, 'refund')
      .mockResolvedValueOnce({ provider_refund_id: 're_failed', status: 'failed' })
      .mockResolvedValueOnce({ provider_refund_id: 're_succeeded', status: 'succeeded' });
    expect((await fixture.refund()).status).toBe(400);
    const failed = await fixture.detail();
    expect(failed).toMatchObject({
      amount_refunded: 0,
      refunds: [{ status: 'failed' }],
    });
    const [record] = await sql`
      select provider_refund_id from sellbase.refunds where id = ${failed.refunds[0].id}`;
    expect(record?.provider_refund_id).toBe('re_failed');
    expect(await fixture.refundEvents()).toHaveLength(0);
    const retry = await fixture.refund();
    expect(retry.status).toBe(200);
    expect(retry.body.amount_refunded).toBe(5000);
    expect(retry.body.refunds.map((refund: { status: string }) => refund.status).sort()).toEqual([
      'failed',
      'succeeded',
    ]);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(provider.mock.calls[0]?.[0].idempotency_key).not.toBe(
      provider.mock.calls[1]?.[0].idempotency_key,
    );
    expect(await fixture.refundEvents()).toHaveLength(1);
  });

  it('serializes competing refund attempts while the provider request is in flight', async () => {
    const fixture = await paidOrder();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let finish!: (result: RefundResult) => void;
    const providerResult = new Promise<RefundResult>((resolve) => {
      finish = resolve;
    });
    const provider = vi
      .spyOn(fixture.store.payments.adapter, 'refund')
      .mockImplementationOnce(async () => {
        markStarted();
        return providerResult;
      });
    const first = fixture.refund();
    await started;
    let second;
    try {
      second = await fixture.refund();
    } finally {
      finish({ provider_refund_id: 're_first', status: 'succeeded' });
      await first;
    }
    expect(second?.status).toBe(409);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await fixture.detail()).toMatchObject({ amount_refunded: 5000 });
    expect(await fixture.refundEvents()).toHaveLength(1);
  });

  it('does not cancel or restock an order while its requested refund is pending', async () => {
    const fixture = await paidOrder();
    vi.spyOn(fixture.store.payments.adapter, 'refund').mockResolvedValue({
      provider_refund_id: 're_cancel_pending',
      status: 'pending',
    });
    const result = await fixture.store.request('POST', `/orders/${fixture.id}/cancel`, {
      token: fixture.token,
      body: { reason: 'Customer return', refund: true, restock: true, confirm: true },
    });
    expect(result.status).toBe(409);
    expect(await fixture.detail()).toMatchObject({ status: 'open', amount_refunded: 0 });
    const [inventory] = await sql`
      select on_hand, reserved from sellbase.inventory_levels where variant_id = ${fixture.variantId}`;
    expect(inventory).toEqual({ on_hand: 0, reserved: 0 });
    const cancelled = await sql`
      select id from sellbase.events where entity_id = ${fixture.id} and type = 'order.cancelled'`;
    expect(cancelled).toHaveLength(0);
  });
});
