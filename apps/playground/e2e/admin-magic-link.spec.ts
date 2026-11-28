import { expect, test } from '@playwright/test';

const cases = [
  { name: 'root without trailing slash', entry: '/admin', landing: 'http://localhost:3100/admin/' },
  {
    name: 'nested path with query and fragment',
    entry: '/admin/products?status=draft#details',
    landing: 'http://localhost:3100/admin/',
  },
  {
    name: 'static hash route',
    entry: 'http://localhost:3200/admin/#/products?status=draft',
    landing: 'http://localhost:3200/admin/',
  },
];

for (const { name, entry, landing } of cases) {
  test(`magic link uses the admin landing URL from ${name}`, async ({ page }) => {
    // This regression needs public client configuration, not a real store, user or SMTP.
    const headers = {
      'access-control-allow-origin': new URL(landing).origin,
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers':
        'authorization, apikey, content-type, x-client-info, x-supabase-api-version',
    };
    await page.route('**/functions/v1/sellbase-api/v1/storefront/store', (route) =>
      route.fulfill({ headers, json: { name: 'Test store', logo_url: null } }),
    );
    await page.route('**/auth/v1/otp**', (route) => route.fulfill({ headers, json: {} }));
    await page.goto(entry);
    await page.getByLabel('Correo', { exact: true }).fill('owner@example.com');
    const requestPromise = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === '/auth/v1/otp' && request.method() === 'POST',
    );
    await page.getByRole('button', { name: 'Enviarme un link de acceso', exact: true }).click();
    const request = await requestPromise;
    expect(new URL(request.url()).searchParams.get('redirect_to')).toBe(landing);
    expect(request.postDataJSON()).toMatchObject({
      email: 'owner@example.com',
      create_user: false,
    });
    await expect(
      page.getByText('Revisa tu correo: te enviamos un link para entrar.'),
    ).toBeVisible();
  });
}
