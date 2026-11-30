# Changelog

## Unreleased

- **Immediate notifications:** first confirmations and booking notices remain deliverable after the database clock moves backwards. Explicit future first-delivery schedules, retry backoff and active worker leases retain their waiting rules.

- **Order payment links:** balance and manual-order payments must match a stored issued provider session, order, exact amount and currency. Consumption references the existing payment ledger and rejects unrelated payment IDs; partial links and delayed valid completions remain supported.

- **Hosted API tokens:** the SDK sends existing `sb_live_…` tokens as `Authorization: Sellbase …`, avoiding Supabase gateways' reserved `Bearer sb_…` API-key handling. Staff session JWTs continue to use `Bearer`. Existing token values, hashes, scopes, expiry, and revocation remain valid.

- **Stripe reconnects:** reconnecting refuses unresolved live checks before changing credentials or clearing their evidence. Accepted credential replacement resets completed verification inside the same transaction, so later provider testing cannot erase a newer check. The `live_check` config field is reserved for the server.

- **Durable email delivery:** order, fulfillment, booking-change and reminder messages are persisted in a private notification outbox with stable provider idempotency keys. Provider sends run outside business transactions, stale worker leases are recoverable, and retry exhaustion remains visible in Notifications. Automatic abandoned-cart recovery and manually requested recovery emails remain on their existing path for a separate follow-up.
- **Stripe payment receipts:** hosted Checkout passes the buyer's email to `payment_intent_data[receipt_email]`, allowing Stripe to send the successful-payment receipt in live mode. Sellbase continues to send the separate order confirmation and fulfillment notices; test-mode payments do not automatically send receipts.
- **Admin sign-in links:** magic links return to the admin landing URL even when requested from a nested page or a URL with query/fragment state. Path and static hash routing use the same document URL for the Supabase redirect allowlist.
- **Hosted owner invitations:** `sellbase init --owner-email … --admin-url https://example.com/admin` sends the owner to the specified admin instead of localhost. The installer validates the destination before making changes and passes it through Supabase Auth's `redirect_to` query parameter. Local password-based owner setup is unchanged.
- **Physical variants:** title, price and inventory edits in the admin preserve each variant's weight, dimensions, shipping flag and customs code. Shared shipping controls apply only the field changed; option edits and duplication retain variant specifications. The admin API now returns `hs_code`, and updates preserve omitted codes while explicit `null` clears them.
- **Limited inventory:** Stripe checkout deadlines now trigger provider-confirmed cancellation. SQL cron, API jobs and booking cleanup retain stock until expiry or a terminal failure is verified; completed/pending payments and ambiguous provider errors keep their holds. Duplicate/delayed webhooks do not release consumed stock.
- **Resend:** connection checks accept sending-only API keys without requiring account-wide access. Sender verification and delivery still require an explicit test email; invalid and inactive keys remain rejected.
- **Notification sender:** Settings → Notifications shows the server-resolved sender, including `SELLBASE_EMAIL_FROM`, instead of guessing from the store contact address. Older servers show an unknown/server-configured message. The existing protected `GET /integrations` response adds optional `notification_sender` metadata without exposing credentials.
- **Notification connection status:** Notifications distinguishes loading, failed reads, and a confirmed disconnected provider. Failed reads have a retry action; background refreshes retain the last known status. Provider changes and test-email submissions wait for a usable status response.
- **Stripe webhooks:** use the official Stripe SDK's asynchronous verifier with Web Crypto instead of custom signature parsing and HMAC code. Raw-body verification keeps the five-minute age tolerance and supports multiple signatures during secret rotation. Signature policy now follows Stripe's SDK, including accepting signatures whose signing clock is ahead of the receiver. Payment API calls remain pinned to `2024-06-20`.
- **Any agent:** `npx skills add jlgavel011/sellbase` installs the Sellbase skills (including `add-ecommerce`) in Cursor, Codex, Copilot, Gemini CLI and more.
- **shadcn registry:** `npx shadcn add https://jlgavel011.github.io/sellbase/r/store.json`, or one component at a time.

### What your agent should review

- Apply migration **0015** with the matching API and jobs worker code so immediate initial notification delivery and scheduler wake-up share the same clock-regression rule. Schema version `0015` is required by the doctor. Retry delays, active leases and provider idempotency are unchanged. See [immediate notification delivery](docs/decisions/0021-immediate-notification-delivery.md).

- Apply migration **0014** and deploy its API and webhook handlers together while balance-link issuance and old/in-flight webhook effects are quiesced. The doctor expects schema `0015` after the notification scheduler update. Legacy links have no trustworthy saved binding: reconcile already-paid sessions and retire unpaid old sessions before issuing replacements; do not backfill from event metadata or clear consumed payment references. See [order payment-link binding](docs/decisions/0020-order-payment-link-binding.md) for mixed-version and provider-create recovery boundaries.

- Upgrade the API before updating SDK/CLI/MCP clients, then restart agents. Direct HTTP callers must use `Authorization: Sellbase <existing sb_live_… token>`; use `Bearer` for staff JWTs. No token rotation or database migration is needed. Legacy Bearer API tokens remain accepted by direct/local API deployments, but may be rejected by a hosted gateway. Keep `verify_jwt = false` for the Sellbase API's own authentication. See [API-token authorization](docs/decisions/0019-api-token-authorization.md).

- Reconcile an unresolved Stripe live check against its original account before reconnecting, repairing its webhook secret, or switching modes. `integration_connect` now returns HTTP 409 with the check ID until that evidence is resolved; do not clear the claim or mark an unpaid checkout refunded to bypass it. Credential-generation fencing remains separate: serialize reconnects and live-check starts. See [live-check recovery](docs/plans/stripe-live-check-outcome-safety.md).

- Allow the exact admin landing URL in Supabase Auth (for example, `https://example.com/admin/`). Magic-link sign-in no longer needs every admin subroute in the allowlist and still does not create new users.
- Add `--admin-url` to hosted install commands that invite an owner. Use the exact route (`/admin/` for the static admin), add it to **Supabase Auth → URL Configuration → Redirect URLs**, and configure the production Site URL. The option does not update Supabase Auth settings or the checkout store URL. See the [deploy guide](docs/guides/deploy.md).
- Upgrade the API and admin together with `sellbase upgrade` for physical-spec preservation. To clear a customs code, send `hs_code: null`; omission now preserves it. See [physical variants](docs/guides/physical-variants.md) for the shared controls and per-variant API updates.
- Apply migration **0010** before deploying the matching API, webhook and jobs functions; verify the jobs schedule and Stripe webhook delivery. Review already-expired legacy sessions before reopening checkout.
- Apply migration **0012** before deploying the matching API and jobs functions. The doctor now expects schema `0012`; the private notification payload table has no authenticated/anonymous access. Deploy the migration and functions together so new queued messages are not written against an older worker.
- An uncertain create with no saved Stripe session ID can keep inventory reserved until a signed event or operator reconciliation resolves it. Read the [upgrade and recovery guide](docs/guides/checkout-reservations.md), also [in Spanish](docs/guides/reservas-checkout.md). Manual orders, deposit amounts, balances and non-Stripe expiry behavior are unchanged.

## 0.3.3 — Easier to find

- **New guide:** [Add an ecommerce store to a Next.js app with Supabase](docs/guides/nextjs-supabase-ecommerce.md), also [in Spanish](docs/guides/tienda-nextjs-supabase.md).
- **Discovery:** npm keywords on every package (`nextjs`, `supabase`, `stripe`, `headless-commerce`, `mcp-server`…).
- The MCP registry is updated automatically on every release.

## 0.3.2 — Templates to start from

- **Templates to start from:**
  - `npx sellbase create <dir> --template nextjs|html` copies a ready store and prints the next steps;
  - [`examples/nextjs-store`](examples/nextjs-store): Next.js 16 + Tailwind coffee shop with product pages, cart, checkout, order lookup and the admin at `/admin`, plus a Vercel deploy button;
  - [`examples/html-landing`](examples/html-landing): plain HTML landing page with web components and a Netlify deploy button.
- **New web component `<sellbase-product>`:** a full product page (gallery, description and buy box). With `slug-param="p"`, one `producto.html` serves every product.

## 0.3.1 — Agents find Sellbase

- **Claude Code plugin:**
  - install with `/plugin marketplace add jlgavel011/sellbase` and `/plugin install sellbase@sellbase`;
  - brings every Sellbase skill, a new `add-ecommerce` skill and the MCP server;
  - `/sellbase:setup <your business>` turns the project into a store end to end.
- **MCP registry and Context7:**
  - `server.json` and `mcpName` for the official MCP registry (`io.github.jlgavel011/sellbase`);
  - `context7.json` with the rules agents should follow.
- **The MCP server starts even when Sellbase is not installed yet:** docs tools work, and the other tools answer with the install command. It reads `CLAUDE_PROJECT_DIR` when present.
- **Docs site with `llms.txt`:** https://jlgavel011.github.io/sellbase/

- **Agents help improve Sellbase:**
  - new rule in `CLAUDE.md`/`AGENTS.md` and the Cursor rule;
  - skill `report-to-sellbase`;
  - MCP tool `feedback_draft`;
  - `npx sellbase feedback`.
    An agent that hits a Sellbase bug, or builds an extension other stores would need, drafts a redacted GitHub issue (keys, tokens, emails and phones removed), shows it to the owner and shares it only if they agree.
- **New Sellbase identity:**
  - new logo (an "S" of two layers with an AI spark) and a violet-to-cyan palette;
  - the admin now has a dark frame (top bar and side menu) around a light workspace;
  - command palette (⌘K, Ctrl+K or `/`) to search products, orders and customers and to run actions;
  - AI copilot card on Home (connected agents and prompts to copy);
  - sparklines on the sales metrics;
  - a split sign-in screen with the brand;
  - pill badges, tabular numbers and brand-colored focus rings.
    Stores that set `theme.primary` keep their solid button color. The screenshots come from `apps/playground/scripts/screenshots.mjs`.
- **Icons:** SVG icons instead of emoji in the storefront (web components and React) and in the admin.

## 0.3.0 — Admin v2 and open source release

### What your agent should review

- Run `npx sellbase upgrade --dry-run`, then `npx sellbase upgrade`. Migrations 0003–0009 are additive (0009 adds `checkout_sessions.consents`, `recovery_sent_at` and a trigger that copies consents into orders).
- If the storefront shows an age or terms checkbox, set it in Settings → Checkout (`settings.checkout.required_consent`). The server now requires it, and `<sellbase-checkout>` shows it automatically.
- Set Settings → Checkout → store URL (`settings.site_url`) so abandoned checkout emails can link back to the cart.
- Custom pages or slots that used `PageTitle` still work; new ones should use `Page` and `Layout` from the admin package.

### Admin v2

- **Design:** Sellbase's own design system:
  - SVG icons;
  - top bar with global search (press `/`) and an account menu;
  - side menu with subsections;
  - contextual "unsaved changes" bar, toasts and modals;
  - copy written for store owners.
- **Home:** setup guide with progress, sales metrics, best sellers and "things to do today".
- **Products:**
  - list with status tabs, thumbnails and stock summary;
  - CSV export;
  - editor with drag and drop photos (even before the first save), reordering, alt text, options and variant matrix, compare-at price, inventory, weight, SEO preview, collections and tags;
  - duplicate and archive.
- **Inventory page:** inline stock adjustments, low and out of stock filters (`GET /inventory`).
- **Orders:**
  - tabs (to fulfill, unpaid, open, closed) and more filters;
  - order page with items and thumbnails, payment summary, customer, shipping address, consents, timeline with comments;
  - refunds, cancellation and printable packing slip.
- **Abandoned checkouts:** list, recovery email (manual or automatic) and a link that restores the cart (`GET /checkouts/abandoned`, `POST /checkouts/:id/recovery-email`, `?sellbase_cart=`).
- **Settings in sections:**
  - General, with logo upload (`POST /store/logo`);
  - Payments, Shipping and Taxes;
  - Checkout: store URL, required consent, downloads page, automatic recovery emails;
  - Notifications: Resend and a test email (`POST /notifications/test`);
  - Team, AI agents, Webhooks and Integrations.
- **Other pages redesigned:** customers, discounts, collections, manual orders and appointments.
- **API additions:**
  - `PATCH /products/:id/media` and `DELETE /products/:id/media/:media_id`;
  - `seo` and `collection_ids` in `product_upsert`;
  - `GET /storefront/store`;
  - the order detail now includes item images.
- `sellbase init` creates the owner on a local stack, with the password saved in `.env.sellbase`. `sellbase upgrade` also refreshes the static admin and web components on sites without React.
- `test_purchase` only uses active products.
- **Open source:**
  - README with screenshots;
  - deploy and admin customization guides;
  - CONTRIBUTING, SECURITY and code of conduct;
  - issue and PR templates;
  - npm metadata and a lockstep release workflow (`scripts/release.mjs`, `.github/workflows/release.yml`).

## 0.2.0 — Phase 2

### What your agent should review

- Run `npx sellbase upgrade --dry-run`, then `npx sellbase upgrade`. Migrations 0003–0008 are additive.
- Tokens created before 0008 keep their scopes; grant `webhooks:write` only to agents that must send data out.
- If you edited storefront components, merge the diffs in `.sellbase/updates/` (skill `upgrade`).
- Storefront: `cart-drawer` and `product-detail` now depend on `cart-lines`, `discount-input` and `variant-picker`. Add them with `npx sellbase add cart-drawer product-detail`. Your edited copies stay as they are, with a diff. The default URLs are `/products/<slug>` and `/collections/<slug>`; pass `hrefFor`/`productHref` if yours differ. Add `<CheckoutReturn />` to your thank-you page (skill `add-storefront`).

- Services and appointments: resources, weekly hours, exceptions, bookings with deposits, reminders and `.ics` invites (migrations 0004–0005).
- Order operations: fulfill with tracking, cancel, refund (full or partial), notes and payment links for balances.
- Admin: sales metrics on Home, Customers (with order and appointment history), Discounts and Collections.
- API: `/reports/summary`, `/customers`, `/discounts`, `/collections`. MCP: `report_summary`, `customers_search`, `discount_upsert`, `collection_upsert`.
- Manual orders (`POST /orders`): paid in cash/transfer/terminal or with a Stripe payment link (migration 0006). Order filters by status, delivery, channel and dates.
- Products: CSV import (our template, Spanish headers or a Shopify export) and bulk publish/archive/price changes with a preview. MCP: `order_create`, `products_import`, `products_bulk`.
- Settings: team invites and roles, API tokens with scopes and an AI agents activity log, outbound webhooks signed with HMAC and retried with backoff (migration 0007). MCP: `webhook_setup`.
- Stripe live mode: live keys need confirmation, automatic webhook endpoint with a pinned API version, account status in the doctor and the admin, and a real-money check (minimum charge refunded automatically). MCP: `payments_live_check`. Guide: `docs/guides/stripe-live.md`.
- `webhooks:write` scope (migration 0008), opt-in for agent tokens; agents confirm each webhook.
- **Universal:** Sellbase works in any site. `@sellbase/web` provides `<sellbase-*>` web components (13 KB gzipped, Shadow DOM, themed with CSS variables) for plain HTML, WordPress, Vue, Svelte, Astro and Angular; the admin also ships as a static page with `#/` routes; `sellbase init` installs both on sites without React. The checkout can require a consent checkbox (e.g. 18+).
- Outbound webhooks never reach private networks: private, loopback, link-local and metadata IPs and internal names are refused on save and before each delivery, and redirects are not followed. `SELLBASE_WEBHOOKS_ALLOW_PRIVATE=true` is for the local stack only; the doctor fails if it is on in a deployed project.
- Agent experience: MCP `docs_search` and `storefront_scaffold`; `sellbase init` also writes `AGENTS.md`, `.cursor/mcp.json` and `.sellbase/manifest.json`; new skills `configure-shipping` and `upgrade`; `sellbase token list|revoke`; `docs/llms.txt`, `llms-full.txt` and a generated API reference.
- `sellbase seed <giro>` and `init --seed` (ropa, curso, consultorio, cafeteria). `sellbase init` supports Vite + React projects (VITE_ env vars, components under `src/`, an admin page to mount at `/admin`).
- `sellbase upgrade`: dry run of pending migrations in a rolled-back transaction, backup of the `sellbase` schema (`supabase db dump`), migrations and functions, components updated only when unedited (edited ones get a diff in `.sellbase/updates/`), refreshed agent files and doctor.
- Storefront (SPEC §12): new components `variant-picker`, `discount-input`, `cart-lines`, `cart-page`, `product-carousel`, `order-status` (return page + order lookup), `download-page` and `product-seo`. Accessibility checked with axe: focus handling, radiogroups and live regions. Public API `GET /storefront/collections`, `POST /storefront/orders/lookup`, `GET /storefront/downloads/:token/info`, and the order summary on the checkout status. Hooks `useCollections`, `useCollection`, `useCheckoutStatus`, `useOrderLookup`, `useDownload`; SEO helpers `productJsonLd`, `productMetadata`, `catalogSitemap`, `sitemapXml`; setting `download_page_url`.

## 0.1.0 — Phase 1 (unreleased)

First working version: a clean Next.js project goes from `npx sellbase init --yes` to a successful test purchase (order + email + download) through an AI agent over MCP.

- Schema `sellbase` (migrations 0000–0002) with RLS on every table, checkout and order functions, Vault secrets, storage buckets and a cron job.
- Edge Functions: `sellbase-api`, `sellbase-webhooks`, `sellbase-jobs`.
- Stripe Checkout (redirect, cards with Apple/Google Pay), manual shipping, Resend emails with React Email templates.
- `@sellbase/sdk`, `@sellbase/react`, storefront components, `@sellbase/admin`, `@sellbase/mcp`, `sellbase` CLI (`init`, `doctor`, `add`, `token create`, `mcp`).

### What your agent should review

- Nothing to migrate: this is the first version.
