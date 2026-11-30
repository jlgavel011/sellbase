import type { PaymentsAdapter, RefundResult } from '@sellbase/core';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { StripeConfig } from '../src/stripe-live.js';
import { createTestStore, sendWebhook, sql } from './helpers.js';

type LiveCheck = NonNullable<StripeConfig['live_check']>;

const originalSecrets = { secret_key: 'sk_live_original', webhook_secret: 'whsec_original' };
const replacementSecrets = {
  secret_key: 'sk_live_replacement',
  webhook_secret: 'whsec_replacement',
};

function liveCheck(status: LiveCheck['status']): LiveCheck {
  return {
    id: crypto.randomUUID(),
    status,
    amount: 1000,
    currency: 'MXN',
    created_at: '2026-01-01T00:00:00.000Z',
    ...(status !== 'pending'
      ? {
          paid_at: '2026-01-01T00:01:00.000Z',
          provider_payment_id: 'pi_original',
          refund_attempted_at: '2026-01-01T00:01:00.000Z',
        }
      : {}),
    ...(status === 'refund_pending' || status === 'refund_failed' || status === 'refunded'
      ? { provider_refund_id: 're_original' }
      : {}),
    ...(status === 'refunded' ? { refunded_at: '2026-01-01T00:02:00.000Z' } : {}),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function storedSecret(storeId: string, provider = 'stripe') {
  const [row] = await sql<{ secret: string | null }[]>`
    select sellbase.get_integration_secret(${storeId}, ${provider}) as secret`;
  return row?.secret ? (JSON.parse(row.secret) as Record<string, string>) : null;
}

async function connectedStore(check?: LiveCheck) {
  const store = await createTestStore();
  const owner = await store.staff('owner');
  const config = {
    mode: 'live',
    owner_note: 'Keep this setting',
    last_webhook_at: '2026-01-01T00:01:00.000Z',
    last_webhook_livemode: true,
    webhook: { setup: 'auto', endpoint_id: 'we_original', url: 'https://old.test/stripe' },
    ...(check ? { live_check: check } : {}),
  };
  await sql`
    insert into sellbase.integrations (store_id, provider, kind, status, config, connected_at)
    values (${store.storeId}, 'stripe', 'payments', 'connected', ${sql.json(config as never)}, now())`;
  await sql`select sellbase.set_integration_secret(${store.storeId}, 'stripe', ${JSON.stringify(originalSecrets)})`;
  // Read the real disposable Vault: the shared fixture's default secrets are fixed fakes.
  store.deps.secrets = storedSecret;
  const test = vi.fn(async () => ({ ok: true, message: 'fake Stripe ready' }));
  const account = vi.fn(async () => ({
    id: 'acct_replacement',
    name: 'Test account',
    country: 'MX',
    default_currency: 'MXN',
    mode: 'live' as const,
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
  }));
  const ensureWebhook = vi.fn(async () => ({
    endpoint_id: 'we_replacement',
    secret: 'whsec_auto_replacement',
    created: true,
  }));
  const adapter: PaymentsAdapter = {
    ...store.payments.adapter,
    mode: () => 'live',
    test,
    account,
    ensureWebhook,
  };
  store.deps.payments = async () => adapter;
  const snapshot = async () => {
    const [integration] = await sql<
      {
        config: StripeConfig;
        status: string;
        secret_ref: string | null;
        connected_at: Date | null;
        last_error: string | null;
        updated_at: Date;
      }[]
    >`
      select config, status, secret_ref, connected_at, last_error, updated_at
        from sellbase.integrations where store_id = ${store.storeId} and provider = 'stripe'`;
    if (!integration) throw new Error('Expected Stripe integration');
    const audits = await sql`
      select id from sellbase.audit_log
       where store_id = ${store.storeId} and action = 'integration.connect' order by id`;
    return { integration, secret: await storedSecret(store.storeId), audits };
  };
  const connect = (body: Record<string, unknown> = {}) =>
    store.request('POST', '/integrations/stripe/connect', {
      token: owner,
      body: { ...replacementSecrets, confirm: true, ...body },
    });
  const start = () =>
    store.request('POST', '/integrations/stripe/live-check', {
      token: owner,
      body: { confirm: true, success_url: 'https://shop.test/thanks' },
    });
  return { store, owner, adapter, test, account, ensureWebhook, snapshot, connect, start };
}

async function expectBlocked(
  fixture: Awaited<ReturnType<typeof connectedStore>>,
  body: Record<string, unknown> = {},
) {
  const before = await fixture.snapshot();
  const response = await fixture.connect(body);
  expect(response.status).toBe(409);
  expect(response.body.error).toMatchObject({
    code: 'INVALID_TRANSITION',
    details: { live_check_id: before.integration.config.live_check?.id },
  });
  expect(response.body.error.hint).toContain('original Stripe account');
  expect(await fixture.snapshot()).toEqual(before);
  expect(fixture.test).not.toHaveBeenCalled();
  expect(fixture.account).not.toHaveBeenCalled();
  expect(fixture.ensureWebhook).not.toHaveBeenCalled();
}

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await sql.end();
});

describe('Stripe reconnect claim preservation', () => {
  it.each(['pending', 'paid', 'refund_pending', 'refund_failed'] as const)(
    'keeps a %s check, Vault credentials and audit unchanged',
    async (status) => {
      const fixture = await connectedStore(liveCheck(status));
      await expectBlocked(fixture);
    },
  );

  it.each([
    { name: 'the same credentials', body: originalSecrets },
    { name: 'test-mode credentials', body: { secret_key: 'sk_test_replacement', confirm: false } },
  ])('also refuses $name while a check is unresolved', async ({ body }) => {
    const fixture = await connectedStore(liveCheck('refund_pending'));
    await expectBlocked(fixture, body);
  });

  it('cannot discard or replace an unresolved claim through caller config', async () => {
    const fixture = await connectedStore(liveCheck('refund_pending'));
    for (const replacement of [null, liveCheck('refunded')]) {
      await expectBlocked(fixture, { config: { live_check: replacement } });
    }
  });

  it('rejects caller-managed live_check on first connect without leaving a row or secret', async () => {
    const store = await createTestStore();
    const owner = await store.staff('owner');
    const provider = vi.spyOn(store.payments.adapter, 'test');
    const response = await store.request('POST', '/integrations/stripe/connect', {
      token: owner,
      body: { ...replacementSecrets, confirm: true, config: { live_check: null } },
    });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(response.body.error.hint).toContain('Omit config.live_check');
    expect(
      await sql`select id from sellbase.integrations where store_id = ${store.storeId}`,
    ).toHaveLength(0);
    expect(await storedSecret(store.storeId)).toBeNull();
    expect(
      await sql`select id from sellbase.audit_log where store_id = ${store.storeId} and action = 'integration.connect'`,
    ).toHaveLength(0);
    expect(provider).not.toHaveBeenCalled();
  });

  it('rejects caller-managed live_check without changing a completed check or its keys', async () => {
    const fixture = await connectedStore(liveCheck('refunded'));
    const before = await fixture.snapshot();
    const response = await fixture.connect({ config: { live_check: null } });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(await fixture.snapshot()).toEqual(before);
    expect(fixture.test).not.toHaveBeenCalled();
  });

  it.each(['absent', 'refunded'] as const)(
    'reconnects with an %s check and resets only the prior verification',
    async (status) => {
      const fixture = await connectedStore(status === 'refunded' ? liveCheck(status) : undefined);
      const response = await fixture.connect({ config: { owner_note: 'Updated setting' } });
      expect(response.status).toBe(200);
      const state = await fixture.snapshot();
      expect(state.secret).toEqual(replacementSecrets);
      expect(state.integration.status).toBe('connected');
      expect(state.integration.config).toMatchObject({
        mode: 'live',
        owner_note: 'Updated setting',
        account: { id: 'acct_replacement' },
        webhook: {
          setup: 'manual',
          url: 'https://project.test/functions/v1/sellbase-webhooks/stripe',
        },
      });
      expect(state.integration.config.live_check).toBeUndefined();
      expect(state.integration.config.last_webhook_at).toBeUndefined();
      expect(state.integration.config.last_webhook_livemode).toBeUndefined();
      expect(state.audits).toHaveLength(1);
      expect(fixture.test).toHaveBeenCalledTimes(1);
    },
  );

  it('does not retain old verification if replacement credentials fail their provider test', async () => {
    const fixture = await connectedStore(liveCheck('refunded'));
    fixture.test.mockResolvedValue({ ok: false, message: 'fake rejected key' });
    const response = await fixture.connect();
    expect(response.status).toBe(200);
    const state = await fixture.snapshot();
    expect(state.secret).toEqual(replacementSecrets);
    expect(state.integration).toMatchObject({ status: 'error', last_error: 'fake rejected key' });
    expect(state.integration.config.live_check).toBeUndefined();
    expect(state.integration.config.webhook).toBeUndefined();
    expect(state.integration.config.last_webhook_at).toBeUndefined();
    expect(fixture.account).not.toHaveBeenCalled();
    expect(fixture.ensureWebhook).not.toHaveBeenCalled();
  });

  it('does not block Resend connections or change an unresolved Stripe check', async () => {
    const fixture = await connectedStore(liveCheck('refund_pending'));
    const before = await fixture.snapshot();
    const notify = await fixture.store.deps.notify(fixture.store.storeId);
    vi.spyOn(notify, 'test').mockResolvedValue({ ok: true, message: 'fake Resend ready' });
    fixture.store.deps.notify = async () => notify;
    const response = await fixture.store.request('POST', '/integrations/resend/connect', {
      token: fixture.owner,
      body: { secret_key: 're_replacement', config: { from: 'store@example.test' } },
    });
    expect(response.status).toBe(200);
    expect(response.body.integration).toMatchObject({
      provider: 'resend',
      status: 'connected',
      config: { from: 'store@example.test' },
    });
    expect(await storedSecret(fixture.store.storeId, 'resend')).toEqual({
      secret_key: 're_replacement',
    });
    // The new connection audit belongs to Resend, while Stripe's row and secret stay intact.
    const after = await fixture.snapshot();
    expect(after.integration).toEqual(before.integration);
    expect(after.secret).toEqual(before.secret);
    expect(after.audits).toHaveLength(before.audits.length + 1);
  });

  it('refuses reconnect while checkout creation is in flight and keeps its reservation', async () => {
    const fixture = await connectedStore();
    const started = deferred<undefined>();
    const finish = deferred<undefined>();
    vi.spyOn(fixture.adapter, 'createCheckout').mockImplementation(async (input) => {
      started.resolve(undefined);
      await finish.promise;
      return fixture.store.payments.adapter.createCheckout(input);
    });
    const first = fixture.start();
    await started.promise;
    try {
      await expectBlocked(fixture);
    } finally {
      finish.resolve(undefined);
      expect((await first).status).toBe(200);
    }
    expect((await fixture.snapshot()).integration.config.live_check).toMatchObject({
      status: 'pending',
    });
  });

  it('refuses reconnect during a refund without preventing its original result from persisting', async () => {
    const check = liveCheck('pending');
    const fixture = await connectedStore(check);
    const started = deferred<undefined>();
    const finish = deferred<RefundResult>();
    const refund = vi.spyOn(fixture.adapter, 'refund').mockImplementation(async () => {
      started.resolve(undefined);
      return finish.promise;
    });
    const eventId = `evt_${crypto.randomUUID()}`;
    const first = sendWebhook(
      fixture.store,
      {
        id: eventId,
        data: {
          type: 'live_check.paid',
          provider_event_id: eventId,
          live_check_id: check.id,
          provider_payment_id: 'pi_inflight',
          amount: check.amount,
          currency: check.currency,
        },
      },
      originalSecrets.webhook_secret,
    );
    await started.promise;
    try {
      await expectBlocked(fixture);
    } finally {
      finish.resolve({ provider_refund_id: 're_inflight', status: 'succeeded' });
      expect((await first).status).toBe(200);
    }
    expect(refund).toHaveBeenCalledTimes(1);
    expect((await fixture.snapshot()).integration.config.live_check).toMatchObject({
      id: check.id,
      status: 'refunded',
      provider_payment_id: 'pi_inflight',
      provider_refund_id: 're_inflight',
    });
  });

  it('keeps a new check reserved while the reconnect provider test is in flight', async () => {
    const fixture = await connectedStore(liveCheck('refunded'));
    const started = deferred<undefined>();
    const finish = deferred<undefined>();
    fixture.test.mockImplementation(async () => {
      started.resolve(undefined);
      await finish.promise;
      return { ok: true, message: 'fake Stripe ready' };
    });
    const connecting = fixture.connect();
    await started.promise;
    let reserved: LiveCheck | undefined;
    try {
      // This finishes before the provider test: no database lock spans provider I/O.
      const created = await fixture.start();
      expect(created.status).toBe(200);
      reserved = (await fixture.snapshot()).integration.config.live_check;
      expect(reserved).toMatchObject({ id: created.body.live_check_id, status: 'pending' });
    } finally {
      finish.resolve(undefined);
      expect((await connecting).status).toBe(200);
    }
    const state = await fixture.snapshot();
    expect(state.integration.config.live_check).toEqual(reserved);
    expect(state.secret).toEqual(replacementSecrets);
    expect((await fixture.start()).status).toBe(409);
    expect(fixture.store.payments.created).toHaveLength(1);
  });
});
