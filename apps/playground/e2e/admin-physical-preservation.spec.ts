import { expect, test } from '@playwright/test';

// Browser/form regression with explicit HTTP fixtures. This does not test Auth or persistence.
const id = '11111111-1111-4111-8111-111111111111';
const timestamp = '2026-10-01T00:00:00.000Z';
const physical = [
  {
    weight_g: 120,
    length_cm: 12.5,
    width_cm: 8,
    height_cm: 3,
    requires_shipping: true,
    hs_code: '6505.00',
  },
  {
    weight_g: 740,
    length_cm: 27,
    width_cm: 20.5,
    height_cm: 9,
    requires_shipping: false,
    hs_code: '7117.90',
  },
];
const product = {
  id,
  type: 'physical',
  title: 'Handmade accessories',
  description: 'Two sizes',
  slug: 'handmade-accessories',
  status: 'active',
  tags: [],
  metadata: {},
  seo: {},
  created_at: timestamp,
  updated_at: timestamp,
  resource_ids: [],
  collection_ids: [],
  media: [],
  variants: ['Small', 'Large'].map((size, index) => ({
    id:
      index === 0 ? '22222222-2222-4222-8222-222222222222' : '33333333-3333-4333-8333-333333333333',
    product_id: id,
    sku: size.toUpperCase(),
    title: size,
    option_values: { Size: size },
    price_amount: index === 0 ? 2500 : 4000,
    compare_at_amount: null,
    currency: 'USD',
    status: 'active',
    position: index,
    created_at: timestamp,
    updated_at: timestamp,
    inventory: { on_hand: index === 0 ? 3 : 5, reserved: 0, policy: 'deny' },
    physical: physical[index],
    digital_assets: [],
    service: null,
  })),
};

for (const scenario of ['title and inventory', 'bulk weight', 'equivalent weight formatting']) {
  test(`product editor preserves variant details after ${scenario}`, async ({ page }, testInfo) => {
    const appOrigin = new URL(testInfo.project.use.baseURL ?? 'http://localhost:3100').origin;
    const unhandled: string[] = [];
    const writes: {
      title: string;
      variants: { physical: (typeof physical)[number]; inventory: { on_hand: number } }[];
    }[] = [];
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
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers':
          'authorization, apikey, content-type, idempotency-key, x-client-info, x-supabase-api-version',
      };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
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
        if (path === '/collections') return route.fulfill({ headers, json: { data: [] } });
        if (path === `/products/${id}`) return route.fulfill({ headers, json: product });
        if (path === '/products' && request.method() === 'POST') {
          const body = request.postDataJSON();
          writes.push(body);
          return route.fulfill({
            headers,
            json: {
              ...product,
              ...body,
              updated_at: '2026-10-02T00:00:00.000Z',
              variants: product.variants.map((v, i) => ({ ...v, ...body.variants[i] })),
            },
          });
        }
      }
      unhandled.push(`${request.method()} ${url.origin}${url.pathname}`);
      return route.abort('blockedbyclient');
    });
    await page.goto(`/admin/products/${id}`);
    await expect(page.getByLabel('Título', { exact: true })).toHaveValue(product.title);
    await expect(page.getByTestId('variant-row')).toHaveCount(2);
    if (scenario === 'title and inventory') {
      await page.getByLabel('Título', { exact: true }).fill('Edited accessories');
      await page.getByLabel('Cantidad Large', { exact: true }).fill('6');
    } else {
      await page
        .getByLabel('Peso', { exact: true })
        .fill(scenario === 'bulk weight' ? '310' : '00120');
    }
    await page.getByRole('button', { name: 'Guardar', exact: true }).click();
    await expect(page.getByText('Producto guardado', { exact: true })).toBeVisible();
    expect(writes).toHaveLength(1);
    const saved = writes[0];
    if (!saved) throw new Error('Expected a submitted product');
    expect(saved.variants.map((v) => v.physical)).toEqual(
      physical.map((p) => (scenario === 'bulk weight' ? { ...p, weight_g: 310 } : p)),
    );
    if (scenario === 'title and inventory') {
      expect(saved.title).toBe('Edited accessories');
      expect(saved.variants[1]?.inventory.on_hand).toBe(6);
    }
    expect(unhandled).toEqual([]);
    await testInfo.attach('submitted-product.json', {
      body: JSON.stringify(saved, null, 2),
      contentType: 'application/json',
    });
  });
}
