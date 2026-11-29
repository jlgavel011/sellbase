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
      processed: 1,
      failed: 1,
    });
    expect(await eventState(eventId)).toEqual({
      attempts: 1,
      last_error: 'Notification configuration unavailable',
      processed: false,
    });
    expect(await eventState(other!.id)).toMatchObject({ attempts: 1, processed: true });
    s.deps.notify = original;
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 1,
      failed: 0,
    });
    expect(await eventState(eventId)).toEqual({ attempts: 2, last_error: null, processed: true });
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

  it("does not count another worker's locked event as processed", async () => {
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

  it('does not process a candidate that exhausted its retries after the list was read', async () => {
    const s = await createTestStore();
    await notificationEvent(s);
    const [later] = await sql<{ id: string }[]>`
      insert into sellbase.events (store_id, type, entity, attempts)
      values (${s.storeId}, 'product.updated', 'product', 7) returning id`;
    const entered = gate();
    const release = gate();
    const notify = await s.deps.notify(s.storeId);
    s.deps.notify = async () => ({
      ...notify,
      async send(message) {
        entered.release();
        await release.promise;
        return notify.send(message);
      },
    });

    const worker = runJobs(s.deps, { storeId: s.storeId });
    try {
      await entered.promise;
      // Another worker finished the final attempt while this worker handled an earlier event.
      await sql`update sellbase.events set attempts = 8, last_error = 'final failure' where id = ${later!.id}`;
    } finally {
      release.release();
    }
    expect(await worker).toMatchObject({ processed: 1, failed: 0 });
    expect(await eventState(later!.id)).toEqual({
      attempts: 8,
      last_error: 'final failure',
      processed: false,
    });
  });

  it('does not count an event completed after the candidate list was read', async () => {
    const s = await createTestStore();
    await notificationEvent(s);
    const [later] = await sql<{ id: string }[]>`
      insert into sellbase.events (store_id, type, entity)
      values (${s.storeId}, 'product.updated', 'product') returning id`;
    const entered = gate();
    const release = gate();
    const notify = await s.deps.notify(s.storeId);
    s.deps.notify = async () => ({
      ...notify,
      async send(message) {
        entered.release();
        await release.promise;
        return notify.send(message);
      },
    });

    const worker = runJobs(s.deps, { storeId: s.storeId });
    try {
      await entered.promise;
      await sql`update sellbase.events set processed_at = now(), attempts = 1 where id = ${later!.id}`;
    } finally {
      release.release();
    }
    expect(await worker).toMatchObject({ processed: 1, failed: 0 });
    expect(await eventState(later!.id)).toEqual({ attempts: 1, last_error: null, processed: true });
  });

  it('rolls back a failed notification and retries with the same provider idempotency key', async () => {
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
      processed: 0,
      failed: 1,
    });
    expect(await eventState(eventId)).toEqual({
      attempts: 1,
      last_error: 'provider temporarily unavailable',
      processed: false,
    });
    expect(
      await sql`select id from sellbase.notifications where event_id = ${eventId}`,
    ).toHaveLength(0);

    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 1,
      failed: 0,
    });
    expect(await eventState(eventId)).toEqual({ attempts: 2, last_error: null, processed: true });
    expect(keys).toEqual([`order_confirmation-${eventId}`, `order_confirmation-${eventId}`]);
    expect(s.emails).toHaveLength(1);
    const notifications = await sql`
      select status from sellbase.notifications where event_id = ${eventId}`;
    expect(notifications).toEqual([{ status: 'sent' }]);
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
  });

  it('stops after eight failures and leaves the error available for inspection', async () => {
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
      expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
        processed: 0,
        failed: 1,
      });
      expect(await eventState(eventId)).toMatchObject({ attempts: attempt, processed: false });
    }
    expect(await runJobs(s.deps, { storeId: s.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(calls).toBe(8);
    expect(await eventState(eventId)).toEqual({
      attempts: 8,
      last_error: 'provider unavailable',
      processed: false,
    });
    expect(
      await sql`select id from sellbase.notifications where event_id = ${eventId}`,
    ).toHaveLength(0);
  });
});
