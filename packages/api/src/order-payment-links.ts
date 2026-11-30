import { sellbaseError, type NormalizedPaymentEvent } from '@sellbase/core';
import type { TransactionSql } from 'postgres';

/** Called only after provider signature verification, inside the receipt transaction. */
export async function recordIssuedOrderPayment(
  tx: TransactionSql,
  storeId: string,
  provider: string,
  payment: Extract<NormalizedPaymentEvent, { type: 'order.balance_paid' }>,
) {
  if (!payment.provider_session_id) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'The balance payment has no provider session.',
      'Reconcile the payment against its issued link before retrying the event.',
    );
  }
  const [link] = await tx<
    { order_id: string; expected_amount: number; currency: string; payment_id: string | null }[]
  >`
    select order_id, expected_amount, currency::text as currency, payment_id
      from sellbase.order_payment_links
     where provider = ${provider} and provider_session_id = ${payment.provider_session_id}
       and store_id = ${storeId} for update`;
  if (!link || link.order_id !== payment.order_id) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'The provider session does not match an issued payment link for this order and store.',
      'Reconcile legacy or unissued sessions with the provider; do not infer a link from event metadata.',
    );
  }
  const [order] = await tx<{ currency: string }[]>`
    select currency::text as currency from sellbase.orders
     where id = ${link.order_id} and store_id = ${storeId} for update`;
  if (!order) {
    throw sellbaseError(
      'NOT_FOUND',
      'Order not found for this store.',
      'Check the order and issued payment link before retrying the event.',
    );
  }
  if (
    !Number.isSafeInteger(payment.amount) ||
    payment.amount <= 0 ||
    payment.amount !== link.expected_amount
  ) {
    throw sellbaseError(
      'INVALID_AMOUNT',
      'The balance payment amount does not match its issued link.',
      'Reconcile the payment against the original link amount before retrying the event.',
    );
  }
  if (payment.currency !== link.currency || payment.currency !== order.currency) {
    throw sellbaseError(
      'CURRENCY_MISMATCH',
      'The payment currency does not match this order and issued link.',
      'Reconcile the payment against the order before retrying the event.',
    );
  }

  const conflict = () =>
    sellbaseError(
      'VALIDATION_ERROR',
      'The payment identity conflicts with this issued link or an existing ledger payment.',
      'Reconcile the provider session and payment; do not reassign a recorded payment or clear link consumption.',
    );
  if (!link.payment_id) {
    const previous = await tx`
      select id from sellbase.payments
       where provider = ${provider} and provider_payment_id = ${payment.provider_payment_id}`;
    if (previous.length > 0) throw conflict();
    // Expiry is not an arrival deadline. Validate the issued amount, not the
    // current balance: partial links and concurrent valid payments retain their policy.
    await tx`select sellbase.record_order_payment(${link.order_id}, ${tx.json({
      provider,
      provider_payment_id: payment.provider_payment_id,
      method: payment.method,
      amount: payment.amount,
      currency: payment.currency,
      raw: payment.raw,
    } as never)})`;
  }

  // record_order_payment deduplicates globally by provider payment ID. Recheck
  // the actual ledger identity after it returns, including a cross-order race.
  // A consumed link's reference is the session-to-ledger binding; raw metadata
  // alone cannot authorize an unrelated or legacy payment as a duplicate.
  const [recorded] = await tx<{ id: string }[]>`
    select id from sellbase.payments
     where provider = ${provider} and provider_payment_id = ${payment.provider_payment_id}
       and store_id = ${storeId} and order_id = ${link.order_id}
       and amount = ${payment.amount} and currency = ${payment.currency}
       and kind = 'balance' and status = 'succeeded'`;
  if (!recorded || (link.payment_id && link.payment_id !== recorded.id)) throw conflict();
  if (link.payment_id) return 'duplicate';
  await tx`
    update sellbase.order_payment_links set payment_id = ${recorded.id}
     where provider = ${provider} and provider_session_id = ${payment.provider_session_id}
       and store_id = ${storeId}`;
  return 'balance_recorded';
}
