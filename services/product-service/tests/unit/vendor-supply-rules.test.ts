import { diffOf, packOf, whatOf } from '../../src/features/vendor-supply/vendor-supply.items.js';
import { describe, expect, it } from 'vitest';

import { uncoveredCategory } from '../../src/features/vendor-supply/index.js';

const base = { variantId: 'v1', categoryId: 'c1', inStock: false };
const today = '2026-12-15';

describe('uncoveredCategory (D-79 licence rule)', () => {
  it('suspends only when no supplier covers the category and there is no stock', () => {
    const f = { ...base, suppliers: [{ status: 'ACTIVE', coverage: { c1: '2026-12-01' } }] };
    expect(uncoveredCategory(f as never, today)).toBe('c1');
  });
  it('keeps stock sellable even when uncovered', () => {
    const f = { ...base, inStock: true, suppliers: [{ status: 'ACTIVE', coverage: { c1: '1970-01-01' } }] };
    expect(uncoveredCategory(f as never, today)).toBeNull();
  });
  it('one covering supplier is enough; categories with no requirement are never suspended', () => {
    const covered = { ...base, suppliers: [{ status: 'ACTIVE', coverage: { c1: '2026-12-01' } }, { status: 'ACTIVE', coverage: { c1: '2027-03-31' } }] };
    expect(uncoveredCategory(covered as never, today)).toBeNull();
    const notRequired = { ...base, suppliers: [{ status: 'ACTIVE', coverage: {} }] };
    expect(uncoveredCategory(notRequired as never, today)).toBeNull();
  });
  it('variants with no vendor link are never licence-suspended', () => {
    expect(uncoveredCategory({ ...base, suppliers: [] }, today)).toBeNull();
  });
});

describe('VendorSupplyService.dependents (D-79 #109)', () => {
  it('counts listings, the ones no other live supplier covers, and licence-suspended ones', async () => {
    const { VendorSupplyService } = await import('../../src/features/vendor-supply/vendor-supply.service.js');
    const repo = {
      vendorVariants: () =>
        Promise.resolve([
          { variantId: 'a', categoryId: 'c1', hold: null },
          { variantId: 'b', categoryId: 'c1', hold: 'LICENCE_UNCOVERED' },
          { variantId: 'c', categoryId: 'c2', hold: null },
        ]),
      readFacts: () =>
        Promise.resolve([
          { variantId: 'a', categoryId: 'c1', inStock: true, suppliers: [{ vendorId: 'me', status: 'ACTIVE', coverage: {} }, { vendorId: 'x', status: 'ACTIVE', coverage: { c1: '2027-01-01' } }] },
          { variantId: 'b', categoryId: 'c1', inStock: false, suppliers: [{ vendorId: 'me', status: 'ACTIVE', coverage: {} }, { vendorId: 'y', status: 'INACTIVE', coverage: {} }] },
          { variantId: 'c', categoryId: 'c2', inStock: false, suppliers: [{ vendorId: 'me', status: 'ACTIVE', coverage: {} }, { vendorId: 'z', status: 'ACTIVE', coverage: { c2: '2026-01-01' } }] },
        ]),
    };
    const svc = new VendorSupplyService({ vendorSupplyRepository: repo } as never);
    expect(await svc.dependents('me', ['c1', 'c2'], today)).toEqual([
      { categoryId: 'c1', listings: 2, atRisk: 1, suspended: 1 },
      { categoryId: 'c2', listings: 1, atRisk: 1, suspended: 0 },
    ]);
  });
});

describe('vendor catalogue items (D-79 P5)', () => {
  it('diffOf keeps only labelled, changed, vendor-visible fields', () => {
    const d = diffOf({ name: 'A', version: 1, seoTitle: 'x', shelfLifeMonths: 12 }, { name: 'B', version: 2, seoTitle: 'y', shelfLifeMonths: 12 });
    expect(d).toEqual([{ field: 'Product name', before: 'A', after: 'B' }]);
  });
  it('diffOf shows added and removed values', () => {
    expect(diffOf(null, { barcode: '8901234567890' })).toEqual([{ field: 'Barcode', before: null, after: '8901234567890' }]);
  });
  it('packOf formats size, unit and multi-packs', () => {
    expect(packOf('100.000', 'ml', 1)).toBe('100 ml');
    expect(packOf('1.000', 'kg', 10)).toBe('1 kg × 10');
  });
  it('whatOf names known and unknown actions', () => {
    expect(whatOf('variant.update')).toBe('Pack details changed');
    expect(whatOf('product.publish')).toMatch(/status/);
  });
});
