import { expect, test } from '@playwright/test';

// HTTP-intercepted browser regression: no backend, provider key, or mail delivery.
for (const scenario of ['pending connection', 'failed query and retry']) {
  test(`notifications distinguish ${scenario}`, async ({ page }, testInfo) => {
    let release: (() => void) | undefined;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requests = 0;
    let retryStarted = false;
    const writes: string[] = [];
    const appOrigin = new URL(testInfo.project.use.baseURL ?? 'http://localhost:3100').origin;
    const unhandled: string[] = [];
    await page.addInitScript(() => {
      localStorage.setItem(
        'sellbase-admin-auth',
        JSON.stringify({
          access_token: 'fixture-access-token',
          refresh_token: 'fixture-refresh-token',
          token_type: 'bearer',
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user: {
            id: '44444444-4444-4444-8444-444444444444',
            email: 'fixture@example.test',
            role: 'authenticated',
            app_metadata: {},
            user_metadata: {},
            aud: 'authenticated',
          },
        }),
      );
    });
    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === appOrigin && !url.pathname.startsWith('/functions/'))
        return route.continue();
      const headers = {
        'access-control-allow-origin': appOrigin,
        'access-control-allow-methods': 'GET, OPTIONS',
        'access-control-allow-headers':
          'authorization, apikey, content-type, idempotency-key, x-client-info, x-supabase-api-version',
      };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (request.method() !== 'GET') writes.push(`${request.method()} ${url.pathname}`);
      const path = url.pathname.replace('/functions/v1/sellbase-api/v1', '');
      if (url.pathname.startsWith('/functions/v1/sellbase-api/v1/')) {
        if (path === '/store')
          return route.fulfill({
            headers,
            json: {
              id: '55555555-5555-4555-8555-555555555555',
              name: 'Fixture store',
              default_currency: 'USD',
              country: 'US',
              default_locale: 'en',
              timezone: 'UTC',
              contact_email: null,
              settings: {},
            },
          });
        if (path === '/integrations') {
          requests += 1;
          if (scenario === 'failed query and retry' && !retryStarted) {
            return route.fulfill({
              status: 503,
              headers,
              json: {
                error: { code: 'INTERNAL_ERROR', message: 'Private fixture diagnostic detail' },
              },
            });
          }
          await deferred;
          return route.fulfill({
            headers,
            json: {
              data: [
                {
                  provider: 'resend',
                  kind: 'notify',
                  status: 'connected',
                  config: {},
                  connected_at: '2026-10-01T00:00:00.000Z',
                  last_error: null,
                },
              ],
            },
          });
        }
      }
      unhandled.push(`${request.method()} ${url.origin}${url.pathname}`);
      return route.abort('blockedbyclient');
    });
    await page.goto('/admin/settings/notifications');
    const testButton = page.getByRole('button', { name: 'Enviar correo de prueba', exact: true });
    if (scenario === 'pending connection') {
      await expect(page.getByRole('status')).toHaveText(
        'Comprobando la conexión del proveedor de correo…',
      );
    } else {
      await expect(page.getByText('Estado de conexión desconocido', { exact: true })).toBeVisible();
      await expect(
        page.getByText(
          'No se pudieron cargar los ajustes de correo. Reintenta para comprobar la conexión.',
          { exact: true },
        ),
      ).toBeVisible();
      await expect(
        page.getByText('Private fixture diagnostic detail', { exact: true }),
      ).toHaveCount(0);
    }
    await expect(page.getByText('Sin conectar', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('API key de Resend (re_…)', { exact: false })).toHaveCount(0);
    await expect(testButton).toBeDisabled();
    if (scenario === 'failed query and retry') {
      expect(requests).toBe(2); // TanStack Query's configured initial attempt + one retry.
      retryStarted = true;
      await page.getByRole('button', { name: 'Reintentar', exact: true }).click();
      await expect.poll(() => requests).toBe(3);
      await expect(testButton).toBeDisabled();
    }
    if (!release) throw new Error('Expected a deferred query resolver');
    release();
    await expect(page.getByText('Resend conectado', { exact: true })).toBeVisible();
    await expect(testButton).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Reintentar', exact: true })).toHaveCount(0);
    await expect(page.getByText('Sin conectar', { exact: true })).toHaveCount(0);
    expect(writes).toEqual([]);
    expect(unhandled).toEqual([]);
    await testInfo.attach('query-sequence.json', {
      body: JSON.stringify({ scenario, requests, writes, unhandled }),
      contentType: 'application/json',
    });
  });
}
