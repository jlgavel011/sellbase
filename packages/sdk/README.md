# @sellbase/sdk

Typed client for the Sellbase API, for browsers, servers and agents. Money is always an integer in minor units; use `formatMoney` to display it.

```ts
import { createSellbase, formatMoney } from '@sellbase/sdk';

const sellbase = createSellbase({ url: process.env.SELLBASE_URL! });
const { data } = await sellbase.products.list();
formatMoney(data[0].min_price_amount!, 'MXN'); // "$349.00"

// Admin and agent routes take a staff session or an sb_live_ token:
const admin = createSellbase({ url, token: process.env.SELLBASE_API_TOKEN });
await admin.admin.orders.search({ fulfillment_status: 'unfulfilled' });
```

Pass the token value to `createSellbase` without an authorization prefix. The SDK sends `Authorization: Sellbase sb_live_…` for API tokens and `Authorization: Bearer <staff JWT>` for staff sessions, including when `token` is a function. For direct HTTP calls, use those same header values. Existing API tokens remain valid; no rotation is needed.

The API retains legacy `Bearer sb_live_…` support, but hosting gateways may reject that header before it reaches the API. Use the `Sellbase` scheme for API-token requests.

Errors carry `code`, `message` and `hint` (the next concrete action). SEO helpers are included: `productJsonLd`, `productMetadata`, `catalogSitemap` and `sitemapXml`.

---

Part of [Sellbase](https://github.com/jlgavel011/sellbase), open source commerce that lives inside your project. MIT licensed.
