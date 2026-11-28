# Deploy to production

Sellbase has no servers of its own. In production it runs in **your** Supabase project (database, Auth, Storage, Edge Functions, cron) and your site runs wherever it runs today (Vercel, Netlify, Cloudflare Pages, a VPS, WordPress hosting…).

## 1. Create the Supabase project

1. Create a project at [supabase.com](https://supabase.com/dashboard).
2. From **Project Settings → API**, copy the project URL, the anon key and the service role key. From **Database → Connect**, copy the connection string (session pooler).
3. Initialize the CLI configuration if it does not exist, then link your repo to it:

   ```bash
   npx supabase@2.118.0 init # skip if supabase/config.toml already exists
   npx supabase@2.118.0 login
   npx supabase@2.118.0 link --project-ref <your-project-ref>
   ```

   The installer currently expects `supabase/config.toml` and Supabase CLI v2 behavior. Use the pinned CLI below for install and upgrade. [CLI v3 changes database targets and hosted confirmations](https://supabase.com/changelog/supabase-cli-v3), and [new projects use JSONC configuration](https://supabase.com/changelog/supabase-cli-config-jsonc-default); support for those changes is a separate follow-up.

4. In **Authentication → URL Configuration**, set **Site URL** to your production site and add the exact admin URL to **Redirect URLs**, such as `https://example.com/admin` or `https://example.com/admin/` for the static admin. Use the same URL in `--admin-url` below, including its path and trailing slash. Follow [Supabase's redirect URL guide](https://supabase.com/docs/guides/auth/redirect-urls).
5. Configure [Supabase Auth's custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp) if needed for the owner invitation. Sellbase's Resend connection in Settings → Notifications handles store emails; it does not configure Auth's email sender.

## 2. Install Sellbase against it

```bash
npx sellbase init --yes \
  --store-name "My store" --currency MXN --country MX \
  --owner-email you@yourstore.com \
  --admin-url https://example.com/admin \
  --supabase-cli "npx supabase@2.118.0" \
  --supabase-url https://<ref>.supabase.co \
  --anon-key <anon key> \
  --service-role-key <service role key> \
  --db-url "postgresql://…"
```

What `init` does:

- **Migrations:** applies them with `supabase db push`.
- **Edge Functions:** deploys `sellbase-api`, `sellbase-webhooks` and `sellbase-jobs`.
- **Store and jobs:** creates the store and schedules the jobs (pg_cron, every minute).
- **Owner:** emails the owner a sign-in invitation that returns to `--admin-url`.
- **Project files:** writes the public config (`.env.local`, or `sellbase/config.js` for sites without React) and the agent files.

The service role key is used only during `init`. It is not written to any file.

`--admin-url` is required when a hosted install uses `--owner-email`. It accepts a complete HTTPS URL; explicit HTTP loopback URLs (`localhost`, `127.0.0.1`, `[::1]`) are also allowed for development. Do not include credentials, query parameters, fragments such as `#/`, or wildcard patterns. The installer validates the value before changing files or services, but you must configure its Supabase Auth allowlist yourself.

Local setup creates an owner with a password and needs no admin URL. To prepare a hosted site before it is deployed, omit `--owner-email`, deploy the site, then rerun `init` with `--owner-email` and `--admin-url` to send the invitation. Make sure the admin page is reachable before opening the email link.

## 3. Deploy your site

- **Next.js / Vite:** set the public variables from `.env.local` in your hosting (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SELLBASE_URL`, or the `VITE_` versions) and deploy as usual. The admin lives at `/admin`.
- **Plain HTML, WordPress or any other site:** upload the `sellbase/` and `admin/` folders with the rest of the site. The admin works at `/admin/` with no server rewrites (it uses `#/` routes).

## 4. Finish setup in the admin

Sign in at `/admin` and follow the **setup guide** on Home. Every step can also be done by your AI agent over MCP.

1. **Settings → General:** logo, brand color, contact email.
2. **Settings → Payments:** paste your Stripe secret key. It is stored in Supabase Vault. On a deployed project the Stripe webhook is created for you. Start with `sk_test_…`; switch to live keys when you are ready ([live payments guide](stripe-live.md)).
3. **Settings → Notifications:** connect Resend with a verified domain so customers get order, shipping and download emails. Send yourself a test email.
4. **Settings → Checkout:**
   - your store URL (used by abandoned checkout emails and payment links);
   - a required checkbox if you sell age-restricted products;
   - automatic recovery emails.
5. **Settings → Shipping and Taxes.**
6. Make a test purchase and check that the order appears in **Orders**.

## 5. Check and keep it healthy

```bash
npx sellbase doctor     # every check with the next step when something is missing
npx sellbase upgrade --supabase-cli "npx supabase@2.118.0" # migrations, functions, components
```

The doctor fails if `SELLBASE_WEBHOOKS_ALLOW_PRIVATE` is on in a deployed project (it is only for the local stack).

**Backups:** Supabase takes daily backups on paid plans. `sellbase upgrade` also dumps the `sellbase` schema before applying migrations.

## Checklist before selling

- [ ] Supabase Auth Site URL and exact admin redirect set; owner invitation reaches the deployed admin
- [ ] Stripe live keys connected and the live check passed (Settings → Payments)
- [ ] Resend connected with your domain; test email received
- [ ] Store URL, contact email, shipping and taxes set
- [ ] A real purchase with your own card, then refunded from the order page
- [ ] Team members invited with the right role (Settings → Team)
- [ ] AI agent tokens only have the scopes they need (Settings → AI agents)
