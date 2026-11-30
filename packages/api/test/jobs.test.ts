import type { NotifyMessage } from '@sellbase/core';
import { afterAll, describe, expect, it } from 'vitest';
import { createSql, runJobs } from '../src/index.js';
import { createTestStore, DB_URL, sql, type TestStore } from './helpers.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function notificationEvent(store: TestStore) {
  const [order] = await sql<{ id: string }[]>`
    insert into sellbase.orders (store_id, number, email, currency, subtotal_amount, total_amount)
    values (${store.storeId}, 1, 'buyer@test.dev', 'MXN', 1000, 1000) returning id`;
  const [event] = await sql<{ id: string }[]>`
    insert into sellbase.events (store_id, type, entity, entity_id, created_at)
    values (${store.storeId}, 'notification.requested', 'order', ${order!.id}, now() - interval '1 minute')
    returning id`;
  return event!.id;
}

async function eventState(id: string) {
  const [row] = await sql<{ attempts: number; last_error: string | null; processed: boolean }[]>`
    select attempts, last_error, processed_at is not null as processed
      from sellbase.events where id = ${id}`;
  return row;
}

afterAll(async () => {
  await sql.end();
});

describe('outbox job claims and retries', () => {
  it('continues durable work when every phase observer call throws', async () => {
    const s = await createTestStore();
    const eventId = await notificationEvent(s);
    const phases: string[] = [];
    expect(
      await runJobs(s.deps, {
        storeId: s.storeId,
        onPhase(phase) {
          phases.push(phase);
          throw new Error('diagnostic observer unavailable');
        },
      }),
    ).toEqual({ processed: 1, failed: 0, webhooks: { sent: 0, failed: 0 } });
    expect(phases).toContain('notification_delivery');
    expect(phases.at(-1)).toBe('checkout.reconcile');
    expect(await eventState(eventId)).toEqual({ attempts: 1, last_error: null, processed: true });
    expect(s.emails.map((message) => message.idempotency_key)).toEqual([
      `order_confirmation-${eventId}`,
    ]);
  });

  it('identifies the worker database connection for phase diagnostics', async () => {
    const pool = createSql(DB_URL, { max: 1, applicationName: 'sellbase-jobs-test' });
    try {
      expect(await pool`select current_setting('application_name') as name`).toEqual([
        { name: 'sellbase-jobs-test' },
      ]);
    } finally {
      await pool.end();
    }
  });

  it('records notification factory failures without blocking events that do not send email', async () => {
    const s = await createTestStore();
    const eventId = await notificationEvent(s);
    const [other] = await sql<{ id: string }[]>`
      insert into sellbase.events (store_id, type, entity)
      values (${s.storeId}, 'product.updated', 'product') returning id`;
    const original = s.deps.notify;
    s.deps.notify = async () => {
      throw new Error('Notification configuration unavailable');
    };
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 2,
      failed: 1,
    });
    expect(await eventState(eventId)).toEqual({ attempts: 1, last_error: null, processed: true });
    expect(await eventState(other!.id)).toMatchObject({ attempts: 1, processed: true });
    const [queued] = await sql<{ id: string }[]>`
      select id from sellbase.notifications where event_id = ${eventId}`;
    expect(queued).toBeDefined();
    s.deps.notify = original;
    await sql`update sellbase.notification_outbox set next_attempt_at = now() where store_id = ${s.storeId}`;
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(await eventState(eventId)).toEqual({ attempts: 1, last_error: null, processed: true });
    expect(s.emails).toHaveLength(1);
  });

  it('resolves notification dependencies without exhausting a three-connection pool', async () => {
    const pool = createSql(DB_URL, { max: 3 });
    const ready = gate();
    let factories = 0;
    const stores = await Promise.all([createTestStore(), createTestStore(), createTestStore()]);
    const events = await Promise.all(stores.map(notificationEvent));
    const workers = stores.map(async (store) => {
      const notify = await store.deps.notify(store.storeId);
      return runJobs(
        {
          ...store.deps,
          sql: pool,
          async notify(id) {
            factories += 1;
            if (factories === 3) ready.release();
            await ready.promise;
            // Edge notification factories read sender settings and Vault credentials
            // from this same pool. Three reserved transaction connections would
            // leave no free connection for any of these queries.
            await pool`select id from sellbase.stores where id = ${id}`;
            return notify;
          },
        },
        { storeId: store.storeId },
      );
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const results = await Promise.race([
        Promise.all(workers),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error('Notification dependency pool deadlock')),
            2500,
          );
        }),
      ]);
      expect(results).toEqual([
        { processed: 1, failed: 0, webhooks: { sent: 0, failed: 0 } },
        { processed: 1, failed: 0, webhooks: { sent: 0, failed: 0 } },
        { processed: 1, failed: 0, webhooks: { sent: 0, failed: 0 } },
      ]);
      expect(stores.map((store) => store.emails.length)).toEqual([1, 1, 1]);
      for (const event of events) {
        expect(await eventState(event)).toMatchObject({ attempts: 1, processed: true });
      }
    } finally {
      clearTimeout(timeout);
      // Bound cleanup even when the unfixed implementation deadlocks. This is a
      // dedicated pool; never terminate the shared fixture/test connections.
      ready.release();
      await pool.end({ timeout: 0 });
      await Promise.allSettled(workers);
    }
  });

  it("does not redeliver another worker's active notification lease", async () => {
    const s = await createTestStore();
    const eventId = await notificationEvent(s);
    const entered = gate();
    const release = gate();
    const notify = await s.deps.notify(s.storeId);
    let calls = 0;
    s.deps.notify = async () => ({
      ...notify,
      async send(message) {
        calls += 1;
        entered.release();
        await release.promise;
        return notify.send(message);
      },
    });

    const first = runJobs(s.deps, { storeId: s.storeId });
    try {
      await entered.promise;
      const second = await runJobs(s.deps, { storeId: s.storeId });
      expect(second).toEqual({ processed: 0, failed: 0, webhooks: { sent: 0, failed: 0 } });
      expect(calls).toBe(1);
    } finally {
      release.release();
      await first;
    }
    expect(await first).toMatchObject({ processed: 1, failed: 0 });
    expect(await eventState(eventId)).toEqual({ attempts: 1, last_error: null, processed: true });
    expect(s.emails).toHaveLength(1);
  });

  it("does not count or modify another worker's locked business event", async () => {
    const s = await createTestStore();
    const eventId = await notificationEvent(s);
    const entered = gate();
    const release = gate();
    const owner = sql.begin(async (tx) => {
      await tx`select id from sellbase.events where id = ${eventId} for update`;
      entered.release();
      await release.promise;
    });
    try {
      await entered.promise;
      expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
        processed: 0,
        failed: 0,
      });
      expect(await eventState(eventId)).toEqual({
        attempts: 0,
        last_error: null,
        processed: false,
      });
      expect(s.emails).toHaveLength(0);
    } finally {
      release.release();
      await owner;
    }
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 1,
      failed: 0,
    });
    expect(s.emails).toHaveLength(1);
  });

  it('commits all candidate business events before starting provider delivery', async () => {
    const s = await createTestStore();
    const eventId = await notificationEvent(s);
    const [other] = await sql<{ id: string }[]>`
      insert into sellbase.events (store_id, type, entity)
      values (${s.storeId}, 'product.updated', 'product') returning id`;
    const entered = gate();
    const release = gate();
    const provider = await s.deps.notify(s.storeId);
    s.deps.notify = async () => ({
      ...provider,
      async send(message) {
        entered.release();
        await release.promise;
        return provider.send(message);
      },
    });

    const worker = runJobs(s.deps, { storeId: s.storeId });
    try {
      await entered.promise;
      expect(await eventState(eventId)).toMatchObject({ attempts: 1, processed: true });
      expect(await eventState(other!.id)).toMatchObject({ attempts: 1, processed: true });
    } finally {
      release.release();
    }
    expect(await worker).toMatchObject({ processed: 2, failed: 0 });
    expect(s.emails).toHaveLength(1);
  });

  it.each(['success', 'failure'] as const)(
    'ignores a stale delivery %s while another worker owns the reclaimed lease',
    async (result) => {
      const s = await createTestStore();
      const eventId = await notificationEvent(s);
      const firstEntered = gate();
      const firstRelease = gate();
      const secondEntered = gate();
      const secondRelease = gate();
      const provider = await s.deps.notify(s.storeId);
      const keys: string[] = [];
      s.deps.notify = async () => ({
        ...provider,
        async send(message) {
          keys.push(message.idempotency_key);
          if (keys.length === 1) {
            firstEntered.release();
            await firstRelease.promise;
            if (result === 'failure') throw new Error('late provider failure');
            return { provider_message_id: 'stale-result' };
          }
          secondEntered.release();
          await secondRelease.promise;
          return { provider_message_id: 'current-result' };
        },
      });
      const first = runJobs(s.deps, { storeId: s.storeId });
      let second: ReturnType<typeof runJobs> | undefined;
      try {
        await firstEntered.promise;
        await sql`
          update sellbase.notification_outbox set locked_at = now() - interval '6 minutes'
           where store_id = ${s.storeId}`;
        second = runJobs(s.deps, { storeId: s.storeId });
        await secondEntered.promise;
        firstRelease.release();
        expect(await first).toMatchObject({ processed: 1, failed: 0 });
        expect(
          await sql`
          select attempts, locked_at is not null as locked, last_error
            from sellbase.notification_outbox where store_id = ${s.storeId}`,
        ).toEqual([{ attempts: 2, locked: true, last_error: null }]);
        expect(
          await sql`
          select status, provider_message_id, error from sellbase.notifications
           where event_id = ${eventId}`,
        ).toEqual([{ status: 'pending', provider_message_id: null, error: null }]);
        expect(
          await sql`
          select id from sellbase.order_events
           where store_id = ${s.storeId} and type = 'notification.sent'`,
        ).toHaveLength(0);
      } finally {
        firstRelease.release();
        secondRelease.release();
        await Promise.all([first, second]);
      }
      expect(
        await sql`
        select status, provider_message_id, error from sellbase.notifications
         where event_id = ${eventId}`,
      ).toEqual([{ status: 'sent', provider_message_id: 'current-result', error: null }]);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBe(`order_confirmation-${eventId}`);
      expect(keys[0]).toBe(keys[1]);
      expect(
        await sql`
        select id from sellbase.order_events
         where store_id = ${s.storeId} and type = 'notification.sent'`,
      ).toHaveLength(1);
      expect(
        await sql`
        select notification_id from sellbase.notification_outbox where store_id = ${s.storeId}`,
      ).toHaveLength(0);
    },
  );

  it('does not overwrite a completed delivery when the previous attempt fails late', async () => {
    const s = await createTestStore();
    const eventId = await notificationEvent(s);
    const entered = gate();
    const release = gate();
    const provider = await s.deps.notify(s.storeId);
    let calls = 0;
    s.deps.notify = async () => ({
      ...provider,
      async send() {
        calls += 1;
        if (calls === 1) {
          entered.release();
          await release.promise;
          throw new Error('old attempt failed after the new worker succeeded');
        }
        return { provider_message_id: 'accepted-result' };
      },
    });
    const first = runJobs(s.deps, { storeId: s.storeId });
    try {
      await entered.promise;
      await sql`
        update sellbase.notification_outbox set locked_at = now() - interval '6 minutes'
         where store_id = ${s.storeId}`;
      expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
        processed: 0,
        failed: 0,
      });
    } finally {
      release.release();
    }
    expect(await first).toMatchObject({ processed: 1, failed: 0 });
    expect(
      await sql`
      select status, provider_message_id, error from sellbase.notifications
       where event_id = ${eventId}`,
    ).toEqual([{ status: 'sent', provider_message_id: 'accepted-result', error: null }]);
    expect(
      await sql`
      select id from sellbase.order_events
       where store_id = ${s.storeId} and type = 'notification.sent'`,
    ).toHaveLength(1);
  });

  it('commits the event and retries a durable notification with the same provider idempotency key', async () => {
    const s = await createTestStore();
    const eventId = await notificationEvent(s);
    const notify = await s.deps.notify(s.storeId);
    const keys: string[] = [];
    s.deps.notify = async () => ({
      ...notify,
      async send(message) {
        keys.push(message.idempotency_key);
        if (keys.length === 1) throw new Error('provider temporarily unavailable');
        return notify.send(message);
      },
    });
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 1,
      failed: 1,
    });
    expect(await eventState(eventId)).toEqual({ attempts: 1, last_error: null, processed: true });
    const [queued] = await sql<{ id: string }[]>`
      select id from sellbase.notifications where event_id = ${eventId}`;
    expect(queued).toBeDefined();
    await sql`update sellbase.notification_outbox set next_attempt_at = now() where notification_id = ${queued!.id}`;
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(await eventState(eventId)).toEqual({ attempts: 1, last_error: null, processed: true });
    expect(keys).toEqual([`order_confirmation-${eventId}`, `order_confirmation-${eventId}`]);
    expect(s.emails).toHaveLength(1);
    expect(
      await sql`select status from sellbase.notifications where event_id = ${eventId}`,
    ).toEqual([{ status: 'sent' }]);
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
  });

  it('stops after eight provider failures and leaves the notification available for inspection', async () => {
    const s = await createTestStore();
    const eventId = await notificationEvent(s);
    const notify = await s.deps.notify(s.storeId);
    let calls = 0;
    s.deps.notify = async () => ({
      ...notify,
      async send() {
        calls += 1;
        throw new Error('provider unavailable');
      },
    });
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      if (attempt > 1)
        await sql`update sellbase.notification_outbox set next_attempt_at = now() where store_id = ${s.storeId}`;
      expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
        processed: attempt === 1 ? 1 : 0,
        failed: 1,
      });
    }
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(calls).toBe(8);
    expect(await eventState(eventId)).toEqual({ attempts: 1, last_error: null, processed: true });
    expect(
      await sql`select status, error from sellbase.notifications where event_id = ${eventId}`,
    ).toEqual([{ status: 'failed', error: 'provider unavailable' }]);
    expect(
      await sql`select notification_id from sellbase.notification_outbox where store_id = ${s.storeId}`,
    ).toHaveLength(0);
  });

  it('recovers after a provider accepted the email but the response was lost', async () => {
    const s = await createTestStore();
    const eventId = await notificationEvent(s);
    const provider = await s.deps.notify(s.storeId);
    const accepted = new Map<string, { provider_message_id: string }>();
    const keys: string[] = [];
    s.deps.notify = async () => ({
      ...provider,
      async send(message) {
        keys.push(message.idempotency_key);
        let result = accepted.get(message.idempotency_key);
        if (!result) {
          result = await provider.send(message);
          accepted.set(message.idempotency_key, result);
          throw new Error('provider accepted the message; acknowledgement was lost');
        }
        return result;
      },
    });
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 1,
      failed: 1,
    });
    const [queued] = await sql<{ id: string }[]>`
      select id from sellbase.notifications where event_id = ${eventId}`;
    await sql`update sellbase.notification_outbox set next_attempt_at = now() where notification_id = ${queued!.id}`;
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(keys).toEqual([`order_confirmation-${eventId}`, `order_confirmation-${eventId}`]);
    expect(s.emails).toHaveLength(1);
    expect(await eventState(eventId)).toMatchObject({ processed: true, attempts: 1 });
  });

  it('reuses a message accepted by the pre-outbox worker during an upgrade', async () => {
    const s = await createTestStore();
    const eventId = await notificationEvent(s);
    // The old worker sent this message, then rolled back its SQL transaction. Only
    // its failed source event and the provider's idempotency record survived.
    await sql`
      update sellbase.events set attempts = 1, last_error = 'old acknowledgement lost'
       where id = ${eventId}`;
    const provider = await s.deps.notify(s.storeId);
    const accepted = new Map([
      [`order_confirmation-${eventId}`, { provider_message_id: 'accepted-before-upgrade' }],
    ]);
    s.deps.notify = async () => ({
      ...provider,
      async send(message) {
        const prior = accepted.get(message.idempotency_key);
        if (prior) return prior;
        const sent = await provider.send(message);
        accepted.set(message.idempotency_key, sent);
        return sent;
      },
    });
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 1,
      failed: 0,
    });
    expect(s.emails).toHaveLength(0);
    expect(accepted.size).toBe(1);
    expect(
      await sql`
      select status, provider_message_id from sellbase.notifications where event_id = ${eventId}`,
    ).toEqual([{ status: 'sent', provider_message_id: 'accepted-before-upgrade' }]);
    expect(await eventState(eventId)).toEqual({ attempts: 2, last_error: null, processed: true });
  });

  it('marks an abandoned final-attempt lease failed after a worker crash', async () => {
    const s = await createTestStore();
    const [notification] = await sql<{ id: string }[]>`
      insert into sellbase.notifications (store_id, channel, "to", template)
      values (${s.storeId}, 'email', 'buyer@test.dev', 'order_confirmation') returning id`;
    await sql`
      insert into sellbase.notification_outbox (notification_id, store_id, payload, attempts, next_attempt_at, locked_at)
      values (${notification!.id}, ${s.storeId},
        ${sql.json({ to: 'buyer@test.dev', subject: 'Order confirmation', html: '<p>Order received</p>', text: 'Order received', idempotency_key: `notification-${notification!.id}` })},
        8, now() - interval '6 minutes', now() - interval '6 minutes')`;
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 1,
    });
    expect(
      await sql`select status, error from sellbase.notifications where id = ${notification!.id}`,
    ).toEqual([{ status: 'failed', error: 'Delivery worker stopped after the final attempt.' }]);
    expect(
      await sql`select notification_id from sellbase.notification_outbox where notification_id = ${notification!.id}`,
    ).toHaveLength(0);
    expect(s.emails).toHaveLength(0);
  });

  it('queues a reminder once and retries delivery after its provider fails', async () => {
    const s = await createTestStore();
    const [resource] = await sql<{ id: string }[]>`
      insert into sellbase.resources (store_id, name, timezone)
      values (${s.storeId}, 'Reminder resource', 'UTC') returning id`;
    const [booking] = await sql<{ id: string }[]>`
      insert into sellbase.bookings (store_id, resource_id, status, starts_at, ends_at, occupied, email, created_at)
      values (${s.storeId}, ${resource!.id}, 'confirmed', now() + interval '90 minutes', now() + interval '150 minutes',
              tstzrange(now() + interval '90 minutes', now() + interval '150 minutes'),
              'reminder@test.dev', now() - interval '3 days') returning id`;
    const notify = s.deps.notify;
    s.deps.notify = async () => {
      throw new Error('provider temporarily unavailable');
    };
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 1,
      failed: 1,
    });
    expect(
      await sql`
      select reminder_2h_sent_at is not null as queued from sellbase.bookings where id = ${booking!.id}`,
    ).toEqual([{ queued: true }]);
    s.deps.notify = notify;
    await sql`update sellbase.notification_outbox set next_attempt_at = now() where store_id = ${s.storeId}`;
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(s.emails).toHaveLength(1);
    expect(s.emails[0]?.idempotency_key).toBe(`reminder-2h-${booking!.id}`);
    expect(
      await sql`
      select template, status from sellbase.notifications where store_id = ${s.storeId}`,
    ).toEqual([{ template: 'booking_reminder_2h', status: 'sent' }]);
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(s.emails).toHaveLength(1);
  });

  it("does not finalize another store's exhausted notification lease", async () => {
    const owner = await createTestStore();
    const other = await createTestStore();
    const [notification] = await sql<{ id: string }[]>`
      insert into sellbase.notifications (store_id, channel, "to", template)
      values (${other.storeId}, 'email', 'buyer@test.dev', 'order_confirmation') returning id`;
    await sql`
      insert into sellbase.notification_outbox (notification_id, store_id, payload, attempts, next_attempt_at, locked_at)
      values (${notification!.id}, ${other.storeId},
        ${sql.json({ to: 'buyer@test.dev', subject: 'Order confirmation', html: '<p>Order received</p>', text: 'Order received', idempotency_key: `notification-${notification!.id}` })},
        8, now() - interval '6 minutes', now() - interval '6 minutes')`;

    expect(await runJobs(owner.deps, { storeId: owner.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(
      await sql`select status from sellbase.notifications where id = ${notification!.id}`,
    ).toEqual([{ status: 'pending' }]);
    expect(
      await sql`select notification_id from sellbase.notification_outbox where notification_id = ${notification!.id}`,
    ).toHaveLength(1);
  });
});

describe('notification retry payload and tenant boundaries', () => {
  it('waits for the persisted backoff before retrying the same message', async () => {
    const s = await createTestStore();
    const eventId = await notificationEvent(s);
    const provider = await s.deps.notify(s.storeId);
    const messages: NotifyMessage[] = [];
    s.deps.notify = async () => ({
      ...provider,
      async send(message) {
        messages.push(structuredClone(message));
        if (messages.length === 1) throw new Error('temporary provider failure');
        return provider.send(message);
      },
    });
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 1,
      failed: 1,
    });
    const state = () => sql<
      {
        attempts: number;
        next_attempt_at: Date;
        locked_at: Date | null;
        payload: NotifyMessage;
        last_error: string | null;
        delay_seconds: number;
      }[]
    >`
      select attempts, next_attempt_at, locked_at, payload, last_error,
             extract(epoch from (next_attempt_at - updated_at))::float8 as delay_seconds
        from sellbase.notification_outbox where store_id = ${s.storeId}`;
    const [queued] = await state();
    expect(queued).toMatchObject({
      attempts: 1,
      locked_at: null,
      last_error: 'temporary provider failure',
      delay_seconds: 30,
    });
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(messages).toHaveLength(1);
    expect(await state()).toEqual([queued]);

    await sql`update sellbase.notification_outbox set next_attempt_at = now() where store_id = ${s.storeId}`;
    await runJobs(s.deps, { storeId: s.storeId });
    expect(messages).toHaveLength(2);
    expect(messages[1]).toEqual(messages[0]);
    expect(s.emails).toHaveLength(1);
    expect(await state()).toHaveLength(0);
    expect(await eventState(eventId)).toEqual({ attempts: 1, last_error: null, processed: true });
  });

  it('delivers only the selected store while another store has active queued work', async () => {
    const owner = await createTestStore();
    const other = await createTestStore();
    await notificationEvent(owner);
    const otherEventId = await notificationEvent(other);
    const [notification] = await sql<{ id: string }[]>`
      insert into sellbase.notifications (store_id, channel, "to", template)
      values (${other.storeId}, 'email', 'other@test.dev', 'order_confirmation') returning id`;
    const payload: NotifyMessage = {
      to: 'other@test.dev',
      subject: 'Other store',
      html: '<p>Other order</p>',
      text: 'Other order',
      idempotency_key: `other-${notification!.id}`,
    };
    await sql`
      insert into sellbase.notification_outbox (notification_id, store_id, payload)
      values (${notification!.id}, ${other.storeId}, ${sql.json(payload as never)})`;
    const provider = await owner.deps.notify(owner.storeId);
    const senderStores: string[] = [];
    const adapterStores: string[] = [];
    owner.deps.notificationSender = async (id) => {
      senderStores.push(id);
      return 'Owner Store <orders@owner.test>';
    };
    owner.deps.notify = async (id) => {
      adapterStores.push(id);
      return provider;
    };

    expect(await runJobs(owner.deps, { storeId: owner.storeId })).toMatchObject({
      processed: 1,
      failed: 0,
    });
    expect(senderStores).toEqual([owner.storeId]);
    expect(adapterStores).toEqual([owner.storeId]);
    expect(owner.emails).toHaveLength(1);
    expect(other.emails).toHaveLength(0);
    expect(await eventState(otherEventId)).toEqual({
      attempts: 0,
      last_error: null,
      processed: false,
    });
    expect(
      await sql`
        select status, provider_message_id from sellbase.notifications where id = ${notification!.id}`,
    ).toEqual([{ status: 'pending', provider_message_id: null }]);
    expect(
      await sql`
        select attempts, locked_at, payload from sellbase.notification_outbox
         where notification_id = ${notification!.id}`,
    ).toEqual([{ attempts: 0, locked_at: null, payload }]);
  });

  it('commits the sender before provider I/O and keeps it when settings change on retry', async () => {
    const s = await createTestStore();
    await notificationEvent(s);
    const provider = await s.deps.notify(s.storeId);
    let sender = 'Original Store <orders@original.test>';
    let resolutions = 0;
    const messages: NotifyMessage[] = [];
    s.deps.notificationSender = async () => {
      resolutions += 1;
      return sender;
    };
    s.deps.notify = async () => ({
      ...provider,
      async send(message) {
        const [queued] = await sql<{ payload: NotifyMessage }[]>`
          select payload from sellbase.notification_outbox where store_id = ${s.storeId}`;
        expect(queued?.payload).toEqual(message);
        messages.push(structuredClone(message));
        if (messages.length === 1) throw new Error('provider acknowledgement lost');
        return provider.send(message);
      },
    });

    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 1,
      failed: 1,
    });
    sender = 'Updated Store <orders@updated.test>';
    await sql`update sellbase.notification_outbox set next_attempt_at = now() where store_id = ${s.storeId}`;
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(messages).toHaveLength(2);
    expect(messages[0]?.from).toBe('Original Store <orders@original.test>');
    expect(messages[1]).toEqual(messages[0]);
    expect(resolutions).toBe(1);
    expect(s.emails).toHaveLength(1);
  });

  it('does not freeze a sender or send after another worker reclaimed the lease', async () => {
    const s = await createTestStore();
    await notificationEvent(s);
    const entered = gate();
    const release = gate();
    let resolutions = 0;
    s.deps.notificationSender = async () => {
      resolutions += 1;
      if (resolutions === 1) {
        entered.release();
        await release.promise;
        return 'Stale Store <orders@stale.test>';
      }
      return 'Current Store <orders@current.test>';
    };
    const first = runJobs(s.deps, { storeId: s.storeId });
    try {
      await entered.promise;
      await sql`
        update sellbase.notification_outbox set locked_at = now() - interval '6 minutes'
         where store_id = ${s.storeId}`;
      expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
        processed: 0,
        failed: 0,
      });
    } finally {
      release.release();
      await first;
    }
    expect(s.emails).toHaveLength(1);
    expect(s.emails[0]?.from).toBe('Current Store <orders@current.test>');
    expect(
      await sql`select notification_id from sellbase.notification_outbox where store_id = ${s.storeId}`,
    ).toHaveLength(0);
    expect(
      await sql`
        select id from sellbase.order_events
         where store_id = ${s.storeId} and type = 'notification.sent'`,
    ).toHaveLength(1);
  });
});

describe('notification delivery across clock regressions', () => {
  async function queued(kind: 'immediate' | 'scheduled' | 'retry' | 'leased') {
    const s = await createTestStore();
    const [notification] = await sql<{ id: string }[]>`
      insert into sellbase.notifications (store_id, channel, "to", template)
      values (${s.storeId}, 'email', 'buyer@test.dev', 'order_confirmation') returning id`;
    const payload: NotifyMessage = {
      to: 'buyer@test.dev',
      subject: 'Order confirmation',
      html: '<p>Order received</p>',
      text: 'Order received',
      idempotency_key: `notification-${notification!.id}`,
    };
    // Equal future timestamps reproduce an immediately queued message whose
    // enqueue clock was ahead of the current database clock, without changing it.
    // A scheduled first delivery deliberately has next_attempt_at > created_at.
    await sql`
      insert into sellbase.notification_outbox
        (notification_id, store_id, payload, attempts, created_at, next_attempt_at, locked_at)
      values (${notification!.id}, ${s.storeId}, ${sql.json(payload as never)},
        ${kind === 'retry' ? 1 : 0},
        ${kind === 'scheduled' ? sql`now()` : sql`now() + interval '1 hour'`},
        now() + interval '1 hour',
        ${kind === 'leased' ? sql`now()` : null})`;
    return { s, notificationId: notification!.id, payload };
  }

  it('delivers an immediate first notification after the database clock moves backwards', async () => {
    const { s, notificationId, payload } = await queued('immediate');
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(s.emails).toEqual([payload]);
    expect(
      await sql`select status from sellbase.notifications where id = ${notificationId}`,
    ).toEqual([{ status: 'sent' }]);
    expect(
      await sql`select notification_id from sellbase.notification_outbox where notification_id = ${notificationId}`,
    ).toHaveLength(0);
    await runJobs(s.deps, { storeId: s.storeId });
    expect(s.emails).toHaveLength(1);
  });

  it.each(['scheduled', 'retry', 'leased'] as const)(
    'preserves the waiting condition for a %s notification',
    async (kind) => {
      const { s, notificationId } = await queued(kind);
      const state = () => sql`
        select attempts, created_at, next_attempt_at, locked_at, payload, last_error
          from sellbase.notification_outbox where notification_id = ${notificationId}`;
      const before = await state();
      expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
        processed: 0,
        failed: 0,
      });
      expect(s.emails).toHaveLength(0);
      expect(await state()).toEqual(before);
      expect(
        await sql`select status from sellbase.notifications where id = ${notificationId}`,
      ).toEqual([{ status: 'pending' }]);
    },
  );
});
