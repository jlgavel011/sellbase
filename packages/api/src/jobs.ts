import {
  renderBookingNotice,
  renderOrderConfirmation,
  renderOrderUpdate,
  toLocale,
  type RenderedEmail,
} from '@sellbase/emails';
import type { NotifyAdapter, NotifyMessage } from '@sellbase/core';
import type { TransactionSql } from 'postgres';
import type { Deps } from './deps.js';
import { reconcileCheckoutExpirations } from './checkout-lifecycle.js';
import {
  bookingEmail,
  fulfillDigital,
  loadBookingsForEmail,
  loadOrderEmailProps,
  refreshOrderStatus,
} from './fulfillment.js';
import { sendCartRecoveries } from './handlers/checkouts.js';
import { deliverWebhooks, enqueueWebhooks } from './webhooks-out.js';

const MAX_ATTEMPTS = 8;

interface OutboxEvent {
  id: string;
  type: string;
  store_id: string;
  entity: string;
  entity_id: string | null;
  created_at: Date;
  payload: {
    balance?: boolean;
    notify?: boolean;
    template?: string;
    amount?: number;
    refunded_amount?: number;
    fulfillment_id?: string;
  };
}

/**
 * Processes business events transactionally and provider notifications from a separate
 * durable queue. Event effects and rendered messages commit together; provider I/O runs
 * after commit without holding a database connection. Triggered after writes and by cron.
 */
export async function runJobs(
  deps: Deps,
  options: { limit?: number; storeId?: string; onPhase?: (phase: string) => void } = {},
) {
  const { sql } = deps;
  const phase = (name: string) => {
    try {
      options.onPhase?.(name);
    } catch {
      /* Diagnostics must not change worker behavior. */
    }
  };
  phase('checkout.release_expired');
  await sql`select sellbase.release_expired_checkouts()`;
  phase('events.scan');

  const summary = { processed: 0, failed: 0 };
  const events = await sql<{ id: string; store_id: string }[]>`
    select id, store_id from sellbase.events
     where processed_at is null and attempts < ${MAX_ATTEMPTS}
       ${options.storeId ? sql`and store_id = ${options.storeId}` : sql``}
     order by created_at limit ${options.limit ?? 50}`;

  phase('events.process');
  for (const event of events) {
    const outcome = await sql.begin(async (tx) => {
      const [locked] = await tx<OutboxEvent[]>`
        select id, type, store_id, entity, entity_id, payload, created_at from sellbase.events
         where id = ${event.id} and store_id = ${event.store_id}
           and processed_at is null and attempts < ${MAX_ATTEMPTS}
         for update skip locked`;
      if (!locked) return 'skipped';
      try {
        // Roll back partial fulfillment/notification writes on failure, while keeping
        // the claim locked until the retry counter and error have been committed.
        await tx.savepoint(async (attempt) => {
          await handle(deps, attempt, locked);
          await enqueueWebhooks(attempt, locked);
          await attempt`update sellbase.events set processed_at = now(), attempts = attempts + 1, last_error = null where id = ${locked.id}`;
        });
        return 'processed';
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await tx`update sellbase.events set attempts = attempts + 1, last_error = ${message} where id = ${locked.id}`;
        return 'failed';
      }
    });
    if (outcome === 'processed') summary.processed += 1;
    if (outcome === 'failed') summary.failed += 1;
  }
  phase('booking_reminders');
  await sendReminders(deps, summary, options.storeId);
  phase('notification_delivery');
  await deliverPendingNotifications(deps, summary, options.storeId);
  phase('cart_recoveries');
  summary.processed += await sendCartRecoveries(deps, options.storeId);
  phase('outgoing_webhooks');
  const hooks = await deliverWebhooks(deps, options.storeId ? { storeId: options.storeId } : {});
  // Fulfillment and notifications must not wait behind a slow payment provider.
  phase('checkout.reconcile');
  await reconcileCheckoutExpirations(deps, options);
  return { ...summary, webhooks: hooks };
}

/**
 * Appointment reminders 24 h and 2 h before (SPEC §9). Each reminder is claimed with an
 * UPDATE … RETURNING so concurrent runs only queue it once. The existing *_sent_at
 * columns record queueing, while notifications.status records provider acceptance.
 * Bookings made inside the window (e.g. booked 3 h ahead) skip the 24 h reminder.
 */
async function sendReminders(
  deps: Deps,
  summary: { processed: number; failed: number },
  storeId?: string,
) {
  const { sql } = deps;
  for (const [column, hours] of [
    ['reminder_24h_sent_at', 24],
    ['reminder_2h_sent_at', 2],
  ] as const) {
    const candidates = await sql<{ id: string }[]>`
      select id from sellbase.bookings
       where status = 'confirmed' and ${sql(column)} is null and email is not null
         ${storeId ? sql`and store_id = ${storeId}` : sql``}
         and starts_at <= now() + ${`${hours} hours`}::interval and starts_at > now()
         ${hours === 24 ? sql`and starts_at > now() + interval '2 hours'` : sql``}
       order by starts_at limit 50`;
    for (const candidate of candidates) {
      try {
        // Claiming the reminder and queuing its email are atomic. If rendering or
        // persistence fails, the reminder timestamp rolls back and the next run retries.
        const queued = await sql.begin(async (tx) => {
          const [booking] = await tx<
            {
              id: string;
              store_id: string;
              order_id: string | null;
              email: string | null;
              send: boolean;
            }[]
          >`
            update sellbase.bookings set ${tx(column)} = now()
             where id = ${candidate.id} and status = 'confirmed' and ${tx(column)} is null
               and email is not null
               ${storeId ? tx`and store_id = ${storeId}` : tx``}
               and starts_at <= now() + ${`${hours} hours`}::interval and starts_at > now()
               ${hours === 24 ? tx`and starts_at > now() + interval '2 hours'` : tx``}
             returning id, store_id, order_id, email::text,
                       created_at < starts_at - ${`${hours} hours`}::interval as send`;
          if (!booking?.send || !booking.email) return false;
          const [b] = await loadBookingsForEmail(tx, { bookingId: booking.id });
          if (!b) return false;
          const props = booking.order_id
            ? await loadOrderEmailProps(tx, booking.order_id, [])
            : null;
          const locale = props?.locale ?? 'es';
          const brand = props?.brand ?? {
            store_name: b.store_name,
            logo_url: null,
            brand_color: null,
            contact_email: b.contact_email,
          };
          const { view, attachment } = bookingEmail(b, locale);
          const email = await renderBookingNotice({
            kind: 'reminder',
            brand,
            locale,
            booking: view,
          });
          await queueNotification(tx, {
            storeId: booking.store_id,
            eventId: null,
            orderId: booking.order_id,
            to: booking.email,
            template: `booking_reminder_${hours}h`,
            idempotencyKey: `reminder-${hours}h-${booking.id}`,
            email,
            attachments: [attachment],
          });
          return true;
        });
        if (queued) summary.processed += 1;
      } catch (error) {
        summary.failed += 1;
        console.error('[sellbase-jobs] reminder queue failed', candidate.id, error);
      }
    }
  }
}

/** Runs the outbox in the background after a write, when the runtime supports it. */
export function kickJobs(deps: Deps) {
  deps.background?.(
    runJobs(deps).catch((error: unknown) => console.error('[sellbase-jobs]', error)),
  );
}

async function handle(deps: Deps, tx: TransactionSql, event: OutboxEvent) {
  const orderId = event.entity_id;
  if (!orderId) return;
  const notify = event.payload.notify !== false;
  switch (event.type) {
    case 'order.paid': {
      const links = await fulfillDigital(deps, tx, orderId);
      await refreshOrderStatus(tx, orderId);
      // A balance that completes a deposit order only emails again when it unlocks downloads.
      if (notify && (!event.payload.balance || links.length > 0))
        await confirmation(tx, event, orderId, links);
      return;
    }
    case 'order.deposit_paid':
      await confirmation(tx, event, orderId, []);
      return;
    case 'notification.requested':
      if (event.payload.template === 'order_shipped') await update(tx, event, orderId, 'shipped');
      else await confirmation(tx, event, orderId, []);
      return;
    case 'fulfillment.shipped':
      if (notify) await update(tx, event, orderId, 'shipped');
      return;
    case 'refund.created':
      if (notify) await update(tx, event, orderId, 'refunded');
      return;
    case 'order.cancelled':
      if (notify) await update(tx, event, orderId, 'cancelled');
      return;
    case 'booking.rescheduled':
    case 'booking.cancelled':
      if (notify)
        await bookingNotice(
          tx,
          event,
          orderId,
          event.type === 'booking.rescheduled' ? 'rescheduled' : 'cancelled',
        );
      return;
    default:
      return; // other events have no side effects yet
  }
}

async function bookingNotice(
  tx: TransactionSql,
  event: OutboxEvent,
  bookingId: string,
  kind: 'rescheduled' | 'cancelled',
) {
  const [b] = await loadBookingsForEmail(tx, { bookingId });
  const [row] = await tx<
    { order_id: string | null; email: string | null; currency: string; locale: string }[]
  >`
    select bk.order_id, bk.email::text, s.default_currency::text as currency, s.default_locale as locale
      from sellbase.bookings bk join sellbase.stores s on s.id = bk.store_id where bk.id = ${bookingId}`;
  if (!b || !row?.email) return;
  const props = row.order_id ? await loadOrderEmailProps(tx, row.order_id, []) : null;
  const locale = props?.locale ?? toLocale(row.locale);
  const brand = props?.brand ?? {
    store_name: b.store_name,
    logo_url: null,
    brand_color: null,
    contact_email: b.contact_email,
  };
  const { view, attachment } = bookingEmail(b, locale);
  const email =
    kind === 'rescheduled'
      ? await renderBookingNotice({ kind, brand, locale, booking: view })
      : await renderBookingNotice({
          kind,
          brand,
          locale,
          booking: view,
          refunded_amount: event.payload.refunded_amount ?? 0,
          currency: props?.order.currency ?? row.currency,
        });
  await deliver(
    tx,
    event,
    row.order_id,
    row.email,
    `booking_${kind}`,
    email,
    kind === 'rescheduled' ? [attachment] : [],
  );
}

async function confirmation(
  tx: TransactionSql,
  event: OutboxEvent,
  orderId: string,
  links: Awaited<ReturnType<typeof fulfillDigital>>,
) {
  const props = await loadOrderEmailProps(tx, orderId, links);
  if (!props) return;
  const { email: to, bookings, ...emailProps } = props;
  const email = await renderOrderConfirmation({
    ...emailProps,
    bookings: bookings.map((b) => b.view),
  });
  await deliver(
    tx,
    event,
    orderId,
    to,
    'order_confirmation',
    email,
    bookings.map((b) => b.attachment),
  );
}

async function update(
  tx: TransactionSql,
  event: OutboxEvent,
  orderId: string,
  kind: 'shipped' | 'refunded' | 'cancelled',
) {
  const props = await loadOrderEmailProps(tx, orderId, []);
  if (!props) return;
  const base = {
    brand: props.brand,
    locale: props.locale,
    order: { number: props.order.number, currency: props.order.currency },
  };
  let email: RenderedEmail;
  if (kind === 'shipped') {
    const [shipment] = await tx<
      { carrier: string | null; tracking_number: string | null; tracking_url: string | null }[]
    >`
      select s.carrier, s.tracking_number, s.tracking_url from sellbase.shipments s
        join sellbase.fulfillments f on f.id = s.fulfillment_id
       where f.order_id = ${orderId}
         and (${event.payload.fulfillment_id ?? null}::uuid is null or f.id = ${event.payload.fulfillment_id ?? null}::uuid)
       order by s.created_at desc limit 1`;
    email = await renderOrderUpdate({
      ...base,
      kind,
      carrier: shipment?.carrier ?? null,
      tracking_number: shipment?.tracking_number ?? null,
      tracking_url: shipment?.tracking_url ?? null,
    });
  } else if (kind === 'refunded') {
    email = await renderOrderUpdate({ ...base, kind, amount: event.payload.amount ?? 0 });
  } else {
    email = await renderOrderUpdate({
      ...base,
      kind,
      refunded_amount: event.payload.refunded_amount ?? 0,
    });
  }
  await deliver(tx, event, orderId, props.email, `order_${kind}`, email);
}

async function deliver(
  tx: TransactionSql,
  event: OutboxEvent,
  orderId: string | null,
  to: string,
  template: string,
  email: RenderedEmail,
  attachments: { filename: string; content_base64: string; content_type: string }[] = [],
) {
  await queueNotification(tx, {
    storeId: event.store_id,
    eventId: event.id,
    orderId,
    to,
    template,
    idempotencyKey: `${template}-${event.id}`,
    email,
    attachments,
  });
}

/** Persist the complete message in the same transaction as the event's business effects. */
async function queueNotification(
  tx: TransactionSql,
  input: {
    storeId: string;
    eventId: string | null;
    orderId: string | null;
    to: string;
    template: string;
    idempotencyKey: string;
    email: RenderedEmail;
    attachments?: { filename: string; content_base64: string; content_type: string }[];
  },
) {
  const [notification] = await tx<{ id: string }[]>`
    insert into sellbase.notifications (store_id, event_id, channel, "to", template)
    values (${input.storeId}, ${input.eventId}, 'email', ${input.to}, ${input.template})
    returning id`;
  if (!notification) throw new Error('Notification record was not created.');
  const message: NotifyMessage = {
    to: input.to,
    ...input.email,
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    // Retain the pre-outbox keys: an older worker may have sent the same event
    // before its transaction rolled back during an upgrade.
    idempotency_key: input.idempotencyKey,
  };
  await tx`
    insert into sellbase.notification_outbox (notification_id, store_id, order_id, payload)
    values (${notification.id}, ${input.storeId}, ${input.orderId}, ${tx.json(message as never)})`;
}

/**
 * Claims a durable delivery in a short transaction, sends without holding a database
 * connection, then records the provider result. A stale lease is recoverable after a
 * worker crash. Provider idempotency protects the send/acknowledgement crash window.
 */
async function deliverPendingNotifications(
  deps: Deps,
  summary: { processed: number; failed: number },
  storeId?: string,
) {
  const { sql } = deps;
  // A process can die after claiming its final allowed attempt. Once that lease
  // expires, surface the exhausted notification as failed instead of leaving it pending.
  const abandoned = await sql<{ notification_id: string; store_id: string }[]>`
    select notification_id, store_id from sellbase.notification_outbox
     where attempts >= ${MAX_ATTEMPTS}
       and locked_at < now() - interval '5 minutes'
       ${storeId ? sql`and store_id = ${storeId}` : sql``}
     order by locked_at limit 50`;
  for (const row of abandoned) {
    const finalized = await sql.begin(async (tx) => {
      const [locked] = await tx<{ notification_id: string }[]>`
        select notification_id from sellbase.notification_outbox
         where notification_id = ${row.notification_id}
           and store_id = ${row.store_id}
           and attempts >= ${MAX_ATTEMPTS}
           and locked_at < now() - interval '5 minutes'
         for update skip locked`;
      if (!locked) return false;
      await tx`
        update sellbase.notifications
           set status = 'failed',
               error = coalesce(error, 'Delivery worker stopped after the final attempt.')
         where id = ${row.notification_id} and store_id = ${row.store_id} and status = 'pending'`;
      await tx`delete from sellbase.notification_outbox where notification_id = ${row.notification_id}`;
      return true;
    });
    if (finalized) summary.failed += 1;
  }

  // A first delivery queued for its creation time is immediately eligible even
  // after the database clock moves backwards. Explicit future schedules and
  // retries retain their due time; leases still fence concurrent workers.
  const candidates = await sql<{ notification_id: string; store_id: string }[]>`
    select notification_id, store_id from sellbase.notification_outbox
     where attempts < ${MAX_ATTEMPTS}
       and (next_attempt_at <= now() or (attempts = 0 and next_attempt_at <= created_at))
       and (locked_at is null or locked_at < now() - interval '5 minutes')
       ${storeId ? sql`and store_id = ${storeId}` : sql``}
     order by next_attempt_at, created_at limit 50`;

  const adapters = new Map<string, NotifyAdapter>();
  for (const candidate of candidates) {
    const [claimed] = await sql.begin(
      async (tx) => tx<
        {
          notification_id: string;
          store_id: string;
          order_id: string | null;
          payload: NotifyMessage;
          attempts: number;
        }[]
      >`
      update sellbase.notification_outbox
         set locked_at = now(), attempts = attempts + 1
       where notification_id = ${candidate.notification_id}
         and store_id = ${candidate.store_id}
         and attempts < ${MAX_ATTEMPTS}
         and (next_attempt_at <= now() or (attempts = 0 and next_attempt_at <= created_at))
         and (locked_at is null or locked_at < now() - interval '5 minutes')
       returning notification_id, store_id, order_id, payload, attempts`,
    );
    if (!claimed) continue;

    try {
      // Freeze the effective sender before the first provider call. Re-resolving a
      // changed store/env default on retry would change the provider request under
      // its existing idempotency key. Resolve outside SQL to avoid pool starvation.
      if (!claimed.payload.from && deps.notificationSender) {
        const from = await deps.notificationSender(claimed.store_id);
        if (from) {
          const payload = { ...claimed.payload, from };
          const frozen = await sql.begin(async (tx) => {
            if (!(await ownsNotificationClaim(tx, claimed))) return false;
            await tx`
              update sellbase.notification_outbox set payload = ${tx.json(payload as never)}
               where notification_id = ${claimed.notification_id} and store_id = ${claimed.store_id}`;
            return true;
          });
          if (!frozen) continue;
          claimed.payload = payload;
        }
      }
      const adapter = adapters.get(claimed.store_id) ?? (await deps.notify(claimed.store_id));
      adapters.set(claimed.store_id, adapter);
      const sent = await adapter.send(claimed.payload);
      await sql.begin(async (tx) => {
        // The attempt number is a monotonic fencing token. If another worker has
        // reclaimed this lease (or finalized it), this result no longer owns the row.
        // Keep the lock until both delivery metadata and the payload removal commit.
        if (!(await ownsNotificationClaim(tx, claimed))) return;
        await tx`
          update sellbase.notifications
             set status = 'sent', provider_message_id = ${sent.provider_message_id}, error = null
           where id = ${claimed.notification_id} and store_id = ${claimed.store_id}`;
        await tx`delete from sellbase.notification_outbox where notification_id = ${claimed.notification_id}`;
        if (claimed.order_id) {
          await tx`
            insert into sellbase.order_events (store_id, order_id, type, message, data)
            values (${claimed.store_id}, ${claimed.order_id}, 'notification.sent',
                    ${`Email sent: ${claimed.payload.subject}`},
                    ${tx.json({ to: claimed.payload.to, provider: adapter.id, notification_id: claimed.notification_id } as never)})`;
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const terminal = claimed.attempts >= MAX_ATTEMPTS;
      const delayMs = Math.min(60 * 60_000, 30_000 * 2 ** (claimed.attempts - 1));
      const recorded = await sql.begin(async (tx) => {
        if (!(await ownsNotificationClaim(tx, claimed))) return false;
        if (terminal) {
          await tx`
            update sellbase.notifications set status = 'failed', error = ${message}
             where id = ${claimed.notification_id} and store_id = ${claimed.store_id}`;
          await tx`delete from sellbase.notification_outbox where notification_id = ${claimed.notification_id}`;
        } else {
          await tx`
            update sellbase.notifications set error = ${message}
             where id = ${claimed.notification_id} and store_id = ${claimed.store_id}`;
          await tx`
            update sellbase.notification_outbox
               set locked_at = null,
                   next_attempt_at = now() + (${delayMs}::text || ' milliseconds')::interval,
                   last_error = ${message}
             where notification_id = ${claimed.notification_id}`;
        }
        return true;
      });
      if (recorded) summary.failed += 1;
    }
  }
}

/** Lock and recheck the lease before acknowledging either success or failure. */
async function ownsNotificationClaim(
  tx: TransactionSql,
  claim: { notification_id: string; store_id: string; attempts: number },
) {
  const [owned] = await tx<{ notification_id: string }[]>`
    select notification_id from sellbase.notification_outbox
     where notification_id = ${claim.notification_id} and store_id = ${claim.store_id}
       and attempts = ${claim.attempts} and locked_at is not null
     for update`;
  return owned !== undefined;
}
