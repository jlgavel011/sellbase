import type { AdminProduct } from '@sellbase/sdk';
import { describe, expect, it } from 'vitest';
import { buildBody, emptyForm, fromProduct, regenerate } from '../src/pages/product-editor.js';

function product(): AdminProduct {
  const timestamp = '2026-10-01T00:00:00.000Z';
  const id = '11111111-1111-4111-8111-111111111111';
  return {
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
    variants: [
      {
        id: '22222222-2222-4222-8222-222222222222',
        product_id: id,
        sku: 'SMALL',
        title: 'Small',
        option_values: { Size: 'Small' },
        price_amount: 2500,
        compare_at_amount: null,
        currency: 'USD',
        status: 'active',
        position: 0,
        created_at: timestamp,
        updated_at: timestamp,
        inventory: { on_hand: 3, reserved: 0, policy: 'deny' },
        physical: {
          weight_g: 120,
          length_cm: 12.5,
          width_cm: 8,
          height_cm: 3,
          requires_shipping: true,
          hs_code: '6505.00',
        },
        digital_assets: [],
        service: null,
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        product_id: id,
        sku: 'LARGE',
        title: 'Large',
        option_values: { Size: 'Large' },
        price_amount: 4000,
        compare_at_amount: null,
        currency: 'USD',
        status: 'active',
        position: 1,
        created_at: timestamp,
        updated_at: timestamp,
        inventory: { on_hand: 5, reserved: 0, policy: 'deny' },
        physical: {
          weight_g: 740,
          length_cm: 27,
          width_cm: 20.5,
          height_cm: 9,
          requires_shipping: false,
          hs_code: '7117.90',
        },
        digital_assets: [],
        service: null,
      },
    ],
  };
}

describe('product editor physical specifications', () => {
  it('preserves every variant specification when only the title changes', () => {
    const original = product();
    const initial = fromProduct(original);
    const body = buildBody({ ...initial, title: 'A new title' }, original.id, 'USD', initial);
    expect(body.title).toBe('A new title');
    expect(body.variants.map((v) => v.physical)).toEqual(original.variants.map((v) => v.physical));
  });

  it('preserves every variant specification when only inventory changes', () => {
    const original = product();
    const initial = fromProduct(original);
    const edited = {
      ...initial,
      variants: initial.variants.map((v) => ({ ...v, quantity: '8' })),
    };
    const body = buildBody(edited, original.id, 'USD', initial);
    expect(body.variants.map((v) => v.inventory?.on_hand)).toEqual([8, 8]);
    expect(body.variants.map((v) => v.physical)).toEqual(original.variants.map((v) => v.physical));
  });

  it('changes only weight when the shared weight control changes', () => {
    const original = product();
    const initial = fromProduct(original);
    const body = buildBody({ ...initial, weight: '200' }, original.id, 'USD', initial);
    expect(body.variants.map((v) => v.physical)).toEqual(
      original.variants.map((v) => ({ ...v.physical, weight_g: 200 })),
    );
    expect(original.variants.map((v) => v.physical?.weight_g)).toEqual([120, 740]);
  });

  it('does not bulk-change weight when its numeric value is unchanged', () => {
    const original = product();
    const initial = fromProduct(original);
    const body = buildBody(
      { ...initial, title: 'Renamed', weight: '00120' },
      original.id,
      'USD',
      initial,
    );
    expect(body.variants.map((v) => v.physical)).toEqual(original.variants.map((v) => v.physical));
  });

  it('changes only the shipping flag when that shared control changes', () => {
    const original = product();
    const initial = fromProduct(original);
    const body = buildBody({ ...initial, requiresShipping: false }, original.id, 'USD', initial);
    expect(body.variants.map((v) => v.physical)).toEqual(
      original.variants.map((v) => ({ ...v.physical, requires_shipping: false })),
    );
  });

  it('keeps specifications attached to the surviving variant when the first one is removed', () => {
    const original = product();
    const initial = fromProduct(original);
    const options = [{ name: 'Size', values: ['Large'] }];
    const form = { ...initial, options, variants: regenerate(options, initial.variants) };
    const body = buildBody(form, original.id, 'USD', initial);
    expect(body.variants).toHaveLength(1);
    expect(body.variants[0]?.id).toBe(original.variants[1]?.id);
    expect(body.variants[0]?.physical).toEqual(original.variants[1]?.physical);
  });

  it('preserves existing variants when options are renamed and initializes new ones from the template', () => {
    const initial = fromProduct(product());
    const options = [{ name: 'Fit', values: ['Small', 'Large', 'Extra large'] }];
    const variants = regenerate(options, initial.variants);
    expect(variants.slice(0, 2).map((v) => v.physical)).toEqual(
      initial.variants.map((v) => v.physical),
    );
    expect(variants[2]?.id).toBeUndefined();
    expect(variants[2]?.physical).toEqual(initial.variants[0]?.physical);
    expect(variants[2]?.physical).not.toBe(initial.variants[0]?.physical);
    const body = buildBody(
      { ...initial, options, variants, weight: '300' },
      undefined,
      'USD',
      initial,
    );
    expect(body.variants[2]?.physical).toEqual({ ...initial.variants[0]?.physical, weight_g: 300 });
  });

  it('preserves variant physical details in a duplicated product', () => {
    const original = product();
    const initial = fromProduct(original);
    const form = {
      ...initial,
      variants: initial.variants.map(({ id: _id, ...v }) => ({ ...v, sku: '' })),
    };
    const body = buildBody(form, undefined, 'USD', { ...initial, slug: '' });
    expect(body.id).toBeUndefined();
    expect(body.variants.every((v) => v.id === undefined)).toBe(true);
    expect(body.variants.map((v) => v.physical)).toEqual(original.variants.map((v) => v.physical));
  });

  it('initializes new physical products from the visible shipping controls', () => {
    const initial = emptyForm();
    const body = buildBody(
      { ...initial, title: 'New item', weight: '80', requiresShipping: false },
      undefined,
      'USD',
      initial,
    );
    expect(body.variants[0]?.physical).toEqual({
      weight_g: 80,
      length_cm: 0,
      width_cm: 0,
      height_cm: 0,
      requires_shipping: false,
      hs_code: null,
    });
  });

  it('keeps null and omitted customs codes distinct', () => {
    const original = product();
    const first = original.variants[0];
    const second = original.variants[1];
    if (!first?.physical || !second?.physical) throw new Error('Missing fixture specifications');
    first.physical.hs_code = null;
    delete second.physical.hs_code;
    const initial = fromProduct(original);
    const body = buildBody({ ...initial, title: 'Renamed' }, original.id, 'USD', initial);
    expect(body.variants[0]?.physical?.hs_code).toBeNull();
    expect(body.variants[1]?.physical).not.toHaveProperty('hs_code');
  });

  it('does not send physical specifications for digital or service products', () => {
    const initial = emptyForm();
    for (const type of ['digital', 'service'] as const) {
      const body = buildBody({ ...initial, type }, undefined, 'USD', initial);
      expect(body.variants[0]).not.toHaveProperty('physical');
    }
  });
});
