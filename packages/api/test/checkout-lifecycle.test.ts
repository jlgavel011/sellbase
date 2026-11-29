import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runJobs } from '../src/index.js';
import { createTestStore, sendWebhook, sql, type TestStore } from './helpers.js';

let store: TestStore;
let variant: string;
let token: string;

beforeEach(async () => {
  store = await createTestStore();
  token = await store.token();
  const product = await store.request('POST', '/products', {
    token,
    body: {
      type: 'physical',
      title: 'One remaining item',
      status: 'active',
      variants: [{ price_amount: 15000, inventory: { on_hand: 1 } }],
    },
  });
  expect(product.status).toBe(200);
  variant = product.body.variants[0].id;
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => sql.end());

async function checkout(options: { service?: string; slot?: string; deposit?: boolean } = {}) {
  const cart = await store.request('POST', '/storefront/carts', { body: {} });
  const add = await store.request('POST', `/storefront/carts/${cart.body.token}/items`, {
    body: {
      variant_id: options.service ?? variant,
      quantity: 1,
      ...(options.slot ? { booking_slot: { starts_at: options.slot } } : {}),
    },
  });
  if (add.status !== 200) return add;
  return store.request('POST', '/storefront/checkout', {
    body: {
      cart_token: cart.body.token,
      email: 'buyer@test.dev',
      success_url: 'https://shop.test/thanks',
      cancel_url: 'https://shop.test/cart',
      ...(options.deposit ? { pay_mode: 'deposit' } : {}),
      ...(!options.service
        ? {
            shipping_rate_id: 'manual:flat',
            shipping_address: { line1: 'A', city: 'B', postal_code: '1', country: 'MX' },
          }
        : {}),
    },
  });
}

async function start() {
  const response = await checkout();
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.checkout_session_id as string;
}

async function overdue(id: string) {
  await sql`update sellbase.checkout_sessions set expires_at = now() - interval '1 minute' where id = ${id}`;
  await sql`update sellbase.bookings set expires_at = now() - interval '1 minute' where checkout_session_id = ${id}`;
}

async function inventory() {
  const [row] = await sql<{ on_hand: number; reserved: number }[]>`
    select on_hand, reserved from sellbase.inventory_levels where variant_id = ${variant}`;
  return row;
}

async function hook(id: string, type: string, eventId = `evt_${crypto.randomUUID()}`) {
  return sendWebhook(store, {
    id: eventId,
    data: {
      type,
      provider_event_id: eventId,
      checkout_session_id: id,
      provider_payment_id: `pi_${id}`,
      method: type === 'checkout.pending' ? 'oxxo' : 'card',
      amount: store.payments.created.find((entry) => entry.checkout_session_id === id)
        ?.amount_total,
      currency: 'MXN',
      reason: 'async payment failed',
      raw: {},
    },
  });
}

describe('provider-confirmed reservations', () => {
  it('the SQL cron cannot sell the last item twice while Stripe remains payable', async () => {
    const id = await start();
    await overdue(id);
    await sql`select sellbase.release_expired_checkouts()`;
    await sql`select sellbase.release_checkout_session(${id})`;
    expect(await inventory()).toEqual({ on_hand: 1, reserved: 1 });
    const second = await checkout();
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('OUT_OF_STOCK');
    await runJobs(store.deps, { storeId: store.storeId });
    expect(store.payments.expired).toContain(id);
    expect(await inventory()).toEqual({ on_hand: 1, reserved: 0 });
    expect((await checkout()).status).toBe(200);
  });

  it('keeps paid stock through a delayed webhook and consumes it exactly once', async () => {
    const id = await start();
    store.payments.states.set(id, 'complete'); // payment succeeded; webhook not delivered yet
    await overdue(id);
    await runJobs(store.deps, { storeId: store.storeId });
    await sql`select sellbase.release_expired_checkouts()`;
    expect(await inventory()).toEqual({ on_hand: 1, reserved: 1 });
    expect((await checkout()).body.error.code).toBe('OUT_OF_STOCK');
    const eventId = `evt_${crypto.randomUUID()}`;
    expect((await hook(id, 'checkout.paid', eventId)).body.outcome).toBe('order_placed');
    expect((await hook(id, 'checkout.paid', eventId)).body.outcome).toBe('duplicate');
    await hook(id, 'checkout.paid');
    await hook(id, 'checkout.expired'); // delayed terminal notification cannot free consumed stock
    expect(await inventory()).toEqual({ on_hand: 0, reserved: 0 });
    const orders = await sql`select id from sellbase.orders where checkout_session_id = ${id}`;
    expect(orders).toHaveLength(1);
    const oversold =
      await sql`select id from sellbase.events where store_id = ${store.storeId} and type = 'inventory.oversold'`;
    expect(oversold).toHaveLength(0);
  });

  it('retains completed-but-unpaid deferred sessions until a terminal payment event', async () => {
    const id = await start();
    await hook(id, 'checkout.pending');
    await overdue(id);
    await runJobs(store.deps, { storeId: store.storeId });
    await sql`select sellbase.release_expired_checkouts()`;
    expect(store.payments.expired).not.toContain(id);
    expect(await inventory()).toEqual({ on_hand: 1, reserved: 1 });
    await hook(id, 'payment.failed');
    await hook(id, 'payment.failed');
    expect(await inventory()).toEqual({ on_hand: 1, reserved: 0 });
  });

  it('keeps an ambiguous expiry reserved and retries on a later jobs run', async () => {
    const id = await start();
    await overdue(id);
    vi.spyOn(store.payments.adapter, 'expireCheckout').mockRejectedValueOnce(new Error('timeout'));
    await runJobs(store.deps, { storeId: store.storeId });
    await sql`select sellbase.release_expired_checkouts()`;
    expect(await inventory()).toEqual({ on_hand: 1, reserved: 1 });
    const [row] =
      await sql`select provider_last_error from sellbase.checkout_sessions where id = ${id}`;
    expect(row?.provider_last_error).toContain('Stock remains reserved');
    await runJobs(store.deps, { storeId: store.storeId });
    expect(await inventory()).toEqual({ on_hand: 1, reserved: 0 });
  });

  it('delivers paid-order notifications before attempting slow provider cleanup', async () => {
    const paid = await start();
    await hook(paid, 'checkout.paid');
    await sql`select sellbase.adjust_inventory(${variant}, 1, 'next run', 'staff', 'owner')`;
    const pending = await start();
    await overdue(pending);
    let notifiedBeforeCleanup = false;
    vi.spyOn(store.payments.adapter, 'expireCheckout').mockImplementationOnce(async () => {
      notifiedBeforeCleanup = store.emails.length > 0;
      throw new Error('Provider unavailable');
    });
    await runJobs(store.deps, { storeId: store.storeId });
    expect(notifiedBeforeCleanup).toBe(true);
    expect(await inventory()).toEqual({ on_hand: 1, reserved: 1 });
  });

  it('does not let stale jobs overwrite a paid webhook that won the race', async () => {
    const id = await start();
    await overdue(id);
    vi.spyOn(store.payments.adapter, 'expireCheckout').mockImplementationOnce(async () => {
      expect((await hook(id, 'checkout.paid')).status).toBe(200);
      return 'expired';
    });
    await runJobs(store.deps, { storeId: store.storeId });
    expect(await inventory()).toEqual({ on_hand: 0, reserved: 0 });
    const [row] =
      await sql`select status, provider_status from sellbase.checkout_sessions where id = ${id}`;
    expect(row).toMatchObject({ status: 'completed', provider_status: 'complete' });
  });

  it.each(['checkout.expired', 'checkout.paid'])(
    'recovers an ambiguous creation with no saved provider ID using a verified %s event',
    async (event) => {
      const create = store.payments.adapter.createCheckout.bind(store.payments.adapter);
      vi.spyOn(store.payments.adapter, 'createCheckout').mockImplementationOnce(async (input) => {
        await create(input); // provider created it but the response was lost
        throw new Error('response lost');
      });
      expect((await checkout()).status).toBe(500);
      const id = store.payments.created.at(-1)?.checkout_session_id;
      expect(id).toBeTruthy();
      if (!id) throw new Error('Expected a provider create attempt');
      await overdue(id);
      await runJobs(store.deps, { storeId: store.storeId });
      const [before] =
        await sql`select provider_session_id, status from sellbase.checkout_sessions where id = ${id}`;
      expect(before).toMatchObject({ provider_session_id: null, status: 'open' });
      expect(await inventory()).toEqual({ on_hand: 1, reserved: 1 });
      expect((await hook(id, event)).status).toBe(200);
      const [after] =
        await sql`select provider_session_id from sellbase.checkout_sessions where id = ${id}`;
      expect(after?.provider_session_id).toBe(`cs_test_${id}`);
      expect(await inventory()).toEqual({
        on_hand: event === 'checkout.paid' ? 0 : 1,
        reserved: 0,
      });
    },
  );

  it('refuses a terminal event for a different provider session', async () => {
    const id = await start();
    const response = await sendWebhook(store, {
      id: `evt_${crypto.randomUUID()}`,
      data: {
        type: 'checkout.expired',
        checkout_session_id: id,
        provider_session_id: 'cs_someone_else',
      },
    });
    expect(response.status).toBe(400);
    expect(await inventory()).toEqual({ on_hand: 1, reserved: 1 });
  });

  it('retains a past-due booking and its deposit until the provider is terminal', async () => {
    const product = await store.request('POST', '/products', {
      token,
      body: {
        type: 'service',
        title: 'Limited appointment',
        status: 'active',
        variants: [
          {
            price_amount: 80000,
            service: {
              duration_min: 60,
              min_notice_min: 0,
              deposit_amount: 20000,
              location_type: 'in_person',
            },
          },
        ],
      },
    });
    const service = product.body.variants[0].id as string;
    await store.request('POST', '/resources', {
      token,
      body: {
        name: 'Single seat',
        product_ids: [product.body.id],
        rules: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
          weekday,
          start_time: '08:00',
          end_time: '20:00',
        })),
      },
    });
    const from = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const url = `/storefront/availability?variant_id=${service}&from=${from}`;
    const available = await store.request('GET', url);
    const slot = available.body.slots[0].starts_at as string;
    const response = await checkout({ service, slot, deposit: true });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const id = response.body.checkout_session_id as string;
    expect(store.payments.created.at(-1)?.amount_total).toBe(20000);
    await overdue(id);
    store.payments.states.set(id, 'complete');
    await runJobs(store.deps, { storeId: store.storeId });
    const held = await store.request('GET', url);
    expect(held.body.slots.map((entry: { starts_at: string }) => entry.starts_at)).not.toContain(
      slot,
    );
    const competing = await checkout({ service, slot, deposit: true });
    expect(competing.status).toBe(409);
    expect(competing.body.error.code).toBe('SLOT_UNAVAILABLE');
    await hook(id, 'checkout.paid');
    const [order] =
      await sql`select total_amount::int, amount_paid::int, payment_status from sellbase.orders where checkout_session_id = ${id}`;
    expect(order).toMatchObject({
      total_amount: 80000,
      amount_paid: 20000,
      payment_status: 'partially_paid',
    });
    const [booking] =
      await sql`select status from sellbase.bookings where checkout_session_id = ${id}`;
    expect(booking?.status).toBe('confirmed');
  });
});
