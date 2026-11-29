# ADR 0018: Delegate checkout shipping and payment receipts to Stripe

**Status:** Proposed

## Context

Sellbase already delegates card entry, payment processing, signed payment events, refunds, and successful-payment receipts to Stripe Checkout and the Stripe API. The Stripe adapter currently computes one final shipping amount before Checkout and sends it as one inline fixed shipping option. It does not ask Checkout to collect the shipping address, and the normalized completion event does not preserve the selected shipping option or address.

This duplicates some checkout UI and customer-data collection that Stripe can host. It also creates a boundary that must be explicit: the order reservation and final order are Sellbase records, while Stripe is authoritative for the completed Checkout Session and its final payment/shipping totals.

Stripe Checkout supports hosted shipping-address collection and up to five shipping options. A completed Session exposes the selected shipping details, shipping cost, and final total. These fields arrive through signed webhook events; the browser redirect is not authoritative.

## Decision

Adopt an opt-in Stripe-hosted shipping mode for shops whose policy can be represented by a small set of predetermined fixed rates. Keep the existing Sellbase/manual shipping flow as the fallback for destination-dependent or carrier-calculated rates.

In Stripe-hosted mode:

1. Configure allowed shipping countries and up to five named fixed-amount options. Zero-cost options must be representable.
2. Let Stripe Checkout collect the shipping address and present the configured choices.
3. Include the expected reservation, currency, and allowed shipping-option identity in the server-side checkout context.
4. On a verified signed Checkout Session event, validate the Session ID, store, reservation, currency, selected option, shipping amount, line-item totals, and final amount against the server-side reservation and configured options.
5. Persist the collected address, selected option, and final reconciled amounts atomically with order placement. A mismatch must not create an order or release/consume inventory incorrectly.
6. Make duplicate and out-of-order webhook delivery idempotent. Never use the success redirect as proof of payment or shipping selection.

Do not enable this mode by default until the complete hosted-QA acceptance suite passes.

## Responsibility boundary

| Capability | Owner |
| --- | --- |
| Card/payment UI, payment processing, successful-payment receipt | Stripe Checkout |
| Hosted shipping-address form and configured fixed-rate choice | Stripe Checkout |
| Payment state, signed provider events, provider refunds | Stripe; Sellbase reconciles verified events into its order ledger |
| Inventory reservations, finite release/made-to-order capacity, order state | Sellbase |
| Production queue, ship-by promises, carrier/tracking data, fulfillment state | Sellbase |
| Customer messages that only confirm payment | Prefer Stripe's receipt; avoid duplicate Sellbase mail |
| Messages containing made-to-order timing, digital entitlements, booking details, shipping/tracking, or other Sellbase-owned state | Sellbase notification outbox |

Stripe's receipt must be verified to contain the information needed for the relevant product before suppressing a Sellbase order confirmation. Do not remove messages that contain unique fulfillment or entitlement details. The durable notification outbox remains responsible for those Sellbase-owned messages.

## Explicit non-goals

- No Stripe Tax enablement; it is an additional paid capability and remains off.
- No paid invoice PDFs, custom Checkout domain, or other paid add-ons.
- No carrier-rate API or dynamic shipping promise through standard Checkout.
- No change to production checkout activation.
- No removal of Sellbase inventory, production-capacity, fulfillment, or webhook-reconciliation logic.

## Acceptance criteria

- Hosted mode collects only configured allowed shipping destinations.
- Buyers see only configured shipping choices, including a valid zero-cost choice when configured.
- The signed completion event contains enough verified data to persist the exact address, selected option, shipping amount, and final total.
- Unknown options, changed amounts, currency mismatches, and inconsistent Session metadata are rejected safely.
- Duplicate, delayed, and out-of-order events do not create duplicate orders or release a still-payable reservation.
- Existing manual shipping behavior is unchanged when hosted mode is not configured.
- Stripe sends the payment receipt; Sellbase avoids a duplicate payment-only confirmation only after confirming the receipt carries sufficient purchase detail.
- Sellbase continues sending messages for unique production, fulfillment, digital-delivery, booking, and tracking state.
- All acceptance tests run against isolated QA with Stripe test mode; production remains closed.

## References

- [Create a Checkout Session](https://docs.stripe.com/api/checkout/sessions/create)
- [Checkout Session object](https://docs.stripe.com/api/checkout/sessions/object)
- [Checkout fulfillment](https://docs.stripe.com/payments/checkout/fulfillment)
