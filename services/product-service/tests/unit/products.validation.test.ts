import { describe, expect, it } from 'vitest';

import { updateVariantSchema } from '../../src/features/products/products.validation.js';

const check = (body: object) =>
  updateVariantSchema.body.validate({ reason: 'pack sizes corrected', ...body }).error?.message;

describe('variant order quantities', () => {
  it('refuses a largest quantity below the smallest', () => {
    expect(check({ minOrderQty: 5, maxOrderQty: 2 })).toContain('must not be below');
  });
  it('accepts equal, open and single values', () => {
    expect(check({ minOrderQty: 5, maxOrderQty: 5 })).toBeUndefined();
    expect(check({ minOrderQty: 5, maxOrderQty: null })).toBeUndefined();
    expect(check({ maxOrderQty: 2 })).toBeUndefined();
  });
});
