import type { PaymentsAdapter, RefundResult } from '@sellbase/core';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { loadStripeConfig, patchStripeConfig } from '../src/stripe-live.js';
import { createTestStore, sendWebhook, sql } from './helpers.js';

async function connectedLiveStore() {
  const store = await createTestStore();
  const owner = await store.staff('owner');
  const adapter: PaymentsAdapter = { ...store.payments.adapter, mode: () => 'live' };
  store.deps.payments = async () => adapter;
  await sql`
    insert into sellbase.integrations (store_id, provider, kind, status, config)
    values (${store.storeId}, 'stripe', 'payments', 'connected', '{"mode":"live"}'::jsonb)`;
  const start = () =>
    store.request('POST', '/integrations/stripe/live-check', {
      token: owner,
      body: { confirm: true, success_url: 'https://shop.test/thanks' },
    });
  const state = async () => (await loadStripeConfig(store.deps, store.storeId)).live_check;
  const doctor = async () => {
    const response = await store.request('GET', '/doctor', { token: owner });
    return response.body.checks.find((check: { id: string }) => check.id === 'live_check');
  };
  return { store, adapter, start, state, doctor };
}

async function liveFixture() {
  const fixture = await connectedLiveStore();
  const started = await fixture.start();
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const eventId = `evt_${crypto.randomUUID()}`;
  const event = {
    id: eventId,
    data: {
      type: 'live_check.paid',
      provider_event_id: eventId,
      live_check_id: started.body.live_check_id as string,
      provider_payment_id: `pi_${crypto.randomUUID()}`,
      amount: started.body.amount as number,
      currency: started.body.currency as string,
    },
  };
  return { ...fixture, event };
}

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await sql.end();
});

describe('live-check refund outcomes', () => {
  it.each(['pending', 'failed'] as const)(
    'retains a provider %s refund without verifying or retrying it',
    async (status) => {
      const f = await liveFixture();
      const provider = vi.spyOn(f.adapter, 'refund').mockResolvedValue({
        provider_refund_id: `re_${status}`,
        status,
      });
      expect((await sendWebhook(f.store, f.event)).status).toBe(200);
      const state = await f.state();
      expect(state).toMatchObject({
        status: status === 'pending' ? 'refund_pending' : 'refund_failed',
        provider_payment_id: f.event.data.provider_payment_id,
        provider_refund_id: `re_${status}`,
      });
      expect(state?.refunded_at).toBeUndefined();
      expect(await f.doctor()).toMatchObject({ status: 'warn' });
      expect((await f.doctor()).hint).toContain('Reconcile');
      expect((await sendWebhook(f.store, f.event)).body.outcome).toBe('duplicate');
      expect(
        (await sendWebhook(f.store, { ...f.event, id: `evt_${crypto.randomUUID()}` })).status,
      ).toBe(200);
      expect(
        (
          await sendWebhook(f.store, {
            ...f.event,
            id: `evt_${crypto.randomUUID()}`,
            data: { ...f.event.data, provider_payment_id: 'pi_other_payment' },
          })
        ).status,
      ).toBe(400);
      expect(provider).toHaveBeenCalledTimes(1);
      expect((await f.start()).status).toBe(409);
      expect(f.store.payments.created).toHaveLength(1);
    },
  );

  it('keeps a lost provider response unresolved and sanitizes its error', async () => {
    const f = await liveFixture();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = vi
      .spyOn(f.adapter, 'refund')
      .mockRejectedValue(new Error('Provider timeout with sk_test_private and buyer@example.test'));
    const response = await sendWebhook(f.store, f.event);
    expect(response.status).toBe(500);
    expect(response.body.error.message).toBe(
      'The live-check refund outcome could not be confirmed.',
    );
    expect(await f.state()).toMatchObject({ status: 'refund_pending' });
    expect(JSON.stringify([response.body, await f.state(), await f.doctor()])).not.toMatch(
      /sk_test_private|buyer@example\.test/,
    );
    expect(logged).not.toHaveBeenCalled();
    expect((await sendWebhook(f.store, f.event)).body.outcome).toBe('duplicate');
    expect(provider).toHaveBeenCalledTimes(1);
    expect((await f.start()).status).toBe(409);
  });

  it('recovers a receipt committed before the refund claim, once', async () => {
    const f = await liveFixture();
    const provider = vi.spyOn(f.adapter, 'refund');
    // Persisted boundary left by a crash after receipt commit and before live-check work.
    await sql`insert into sellbase.processed_webhooks (provider, event_id) values ('stripe', ${f.event.id})`;
    const response = await sendWebhook(f.store, f.event);
    expect(response.status).toBe(200);
    expect(response.body.outcome).toBe('duplicate');
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: f.event.data.amount,
        idempotency_key: `live-check-refund-${f.event.data.live_check_id}`,
      }),
    );
    expect(await f.state()).toMatchObject({ status: 'refunded', provider_refund_id: 're_1' });
    expect((await f.state())?.refunded_at).toBeTruthy();
    expect(await f.doctor()).toMatchObject({ status: 'ok' });
    await sendWebhook(f.store, f.event);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('allows one refund claimant while another event arrives during provider I/O', async () => {
    const f = await liveFixture();
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let finish!: (value: RefundResult) => void;
    const result = new Promise<RefundResult>((resolve) => {
      finish = resolve;
    });
    const provider = vi.spyOn(f.adapter, 'refund').mockImplementation(async () => {
      signalStarted();
      return result;
    });
    const first = sendWebhook(f.store, f.event);
    await started;
    try {
      // This completes before provider I/O finishes: no database lock spans the call.
      const second = await sendWebhook(f.store, { ...f.event, id: `evt_${crypto.randomUUID()}` });
      expect(second.status).toBe(200);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(await f.state()).toMatchObject({ status: 'refund_pending' });
    } finally {
      finish({ provider_refund_id: 're_concurrent', status: 'succeeded' });
      await first;
    }
    expect(await f.state()).toMatchObject({
      status: 'refunded',
      provider_refund_id: 're_concurrent',
    });
    const audit =
      await sql`select id from sellbase.audit_log where store_id = ${f.store.storeId} and action = 'integration.live_check'`;
    expect(audit).toHaveLength(1);
  });

  it.each([{ amount: 0 }, { amount: 999 }, { currency: 'USD' }])(
    'rejects mismatched money before claiming, and permits corrected redelivery %#',
    async (change) => {
      const f = await liveFixture();
      const provider = vi.spyOn(f.adapter, 'refund');
      const invalid = { ...f.event, data: { ...f.event.data, ...change } };
      expect((await sendWebhook(f.store, invalid)).status).toBe(400);
      expect(provider).not.toHaveBeenCalled();
      expect(await f.state()).toMatchObject({ status: 'pending' });
      const corrected = await sendWebhook(f.store, f.event);
      expect(corrected.status).toBe(200);
      expect(corrected.body.outcome).toBe('duplicate');
      expect(provider).toHaveBeenCalledTimes(1);
      expect(await f.state()).toMatchObject({ status: 'refunded' });
    },
  );

  it('does not repeat a refund when success cannot be saved locally', async () => {
    const f = await liveFixture();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let failNextStatement = false;
    f.store.deps.sql = new Proxy(f.store.deps.sql, {
      apply(target, thisArg, args) {
        if (failNextStatement) {
          failNextStatement = false;
          throw new Error('Local result persistence unavailable');
        }
        return Reflect.apply(target, thisArg, args);
      },
    });
    const provider = vi.spyOn(f.adapter, 'refund').mockImplementation(async () => {
      failNextStatement = true;
      return { provider_refund_id: 're_unrecorded', status: 'succeeded' };
    });
    expect((await sendWebhook(f.store, f.event)).status).toBe(500);
    expect(await f.state()).toMatchObject({ status: 'refund_pending' });
    expect((await f.state())?.refunded_at).toBeUndefined();
    expect((await sendWebhook(f.store, f.event)).status).toBe(200);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await f.doctor()).toMatchObject({ status: 'warn' });
  });

  it('keeps a legacy paid check unresolved instead of blindly reissuing its refund', async () => {
    const f = await liveFixture();
    const current = await f.state();
    if (!current) throw new Error('Expected live check');
    await patchStripeConfig(f.store.deps, f.store.storeId, {
      live_check: {
        ...current,
        status: 'paid',
        provider_payment_id: f.event.data.provider_payment_id,
      },
    });
    const provider = vi.spyOn(f.adapter, 'refund');
    expect((await sendWebhook(f.store, f.event)).status).toBe(200);
    expect(provider).not.toHaveBeenCalled();
    expect(await f.doctor()).toMatchObject({ status: 'warn' });
    expect((await f.start()).status).toBe(409);
  });

  it('does not overwrite reconciliation performed while the provider call was in flight', async () => {
    const f = await liveFixture();
    vi.spyOn(f.adapter, 'refund').mockImplementation(async () => {
      const claimed = await f.state();
      if (!claimed) throw new Error('Expected live check');
      await patchStripeConfig(f.store.deps, f.store.storeId, {
        live_check: {
          ...claimed,
          status: 'refunded',
          provider_refund_id: 're_reconciled',
          refunded_at: '2026-01-01T00:00:00.000Z',
        },
      });
      return { provider_refund_id: 're_late_response', status: 'succeeded' };
    });
    expect((await sendWebhook(f.store, f.event)).status).toBe(200);
    expect(await f.state()).toMatchObject({
      status: 'refunded',
      provider_refund_id: 're_reconciled',
      refunded_at: '2026-01-01T00:00:00.000Z',
    });
  });

  it('preserves an unresolved check when competing starts arrive', async () => {
    const f = await connectedLiveStore();
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let finish!: () => void;
    const result = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const provider = vi.spyOn(f.adapter, 'createCheckout').mockImplementation(async (input) => {
      signalStarted();
      await result;
      return f.store.payments.adapter.createCheckout(input);
    });
    const first = f.start();
    await started;
    try {
      expect((await f.start()).status).toBe(409);
      expect(provider).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      expect((await first).status).toBe(200);
    }
    expect(await f.state()).toMatchObject({ status: 'pending' });
  });

  it('does not erase an uncertain checkout creation on retry', async () => {
    const f = await connectedLiveStore();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = vi
      .spyOn(f.adapter, 'createCheckout')
      .mockRejectedValue(new Error('Provider timeout'));
    expect((await f.start()).status).toBe(500);
    const unresolved = await f.state();
    expect(unresolved).toMatchObject({ status: 'pending' });
    expect((await f.start()).status).toBe(409);
    expect(await f.state()).toEqual(unresolved);
    expect(provider).toHaveBeenCalledTimes(1);
  });
});
