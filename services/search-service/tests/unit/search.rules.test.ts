import { describe, expect, it } from 'vitest';

import { Access } from '../../src/middleware/access.js';
import type { SearchCaller } from '../../src/middleware/guards.js';
import { INDEXES } from '../../src/features/indexing/index.js';
import {
  aclFilters,
  decodeCursor,
  encodeCursor,
  isIdLike,
  maskQuery,
  normalizeQuery,
  resolveMode,
  searchBody,
} from '../../src/features/search/search.rules.js';

const anon: SearchCaller = { kind: 'ANON', userId: null, access: null };
const customer: SearchCaller = { kind: 'CUSTOMER', userId: 'u-cust', access: null };
const staff = (permissions: string[], warehouses: Record<string, string[]> = {}): SearchCaller => ({
  kind: 'STAFF',
  userId: 'u-staff',
  access: new Access({ permissions, warehouses }),
});

describe('aclFilters: built from the token only', () => {
  it('anonymous: public catalogue only, never staff or personal types', () => {
    expect(aclFilters(anon, 'products')).toEqual([{ term: { isPublic: true } }]);
    expect(aclFilters(anon, 'medicines')).toEqual([
      { term: { isPublic: true } },
      { term: { isMedicine: true } },
    ]);
    expect(aclFilters(anon, 'diseases')).toEqual([{ term: { isPublic: true } }]);
    for (const t of ['warehouses', 'inventory', 'orders', 'prescriptions'] as const)
      expect(aclFilters(anon, t)).toBeNull();
  });

  it('customer: own orders and own prescriptions only', () => {
    expect(aclFilters(customer, 'orders')).toEqual([{ term: { customerUserId: 'u-cust' } }]);
    expect(aclFilters(customer, 'prescriptions')).toEqual([{ term: { farmerUserId: 'u-cust' } }]);
    expect(aclFilters(customer, 'inventory')).toBeNull();
  });

  it('staff: catalogue.view sees non-public products; warehouse keys become warehouse filters', () => {
    expect(aclFilters(staff(['catalogue.view']), 'products')).toEqual([]);
    expect(aclFilters(staff([]), 'products')).toEqual([{ term: { isPublic: true } }]);
    expect(aclFilters(staff(['inventory.view']), 'inventory')).toEqual([]);
    expect(
      aclFilters(staff([], { w1: ['inventory.view'], w2: ['warehouse.view'] }), 'inventory'),
    ).toEqual([{ terms: { warehouseId: ['w1'] } }]);
    // No grant anywhere → the type is not visible at all.
    expect(aclFilters(staff([], { w2: ['warehouse.view'] }), 'inventory')).toBeNull();
  });

  it('staff: orders need GLOBAL orders.view; vets see only their own prescriptions', () => {
    expect(aclFilters(staff(['orders.view']), 'orders')).toEqual([]);
    expect(aclFilters(staff([], { w1: ['orders.view'] }), 'orders')).toBeNull();
    expect(aclFilters(staff(['vets.view']), 'prescriptions')).toEqual([]);
    expect(aclFilters(staff(['vets.consult']), 'prescriptions')).toEqual([
      { term: { vetUserId: 'u-staff' } },
    ]);
    expect(aclFilters(staff(['orders.view']), 'prescriptions')).toBeNull();
  });
});

describe('query hygiene', () => {
  it('normalises and masks before logging / embedding', () => {
    expect(normalizeQuery('  Enro   FLOXACIN ')).toBe('enro floxacin');
    expect(maskQuery('call 98765 43210 or a@b.in')).toBe('call # or #');
    expect(maskQuery('ord-26-0001234')).toBe('ord-#');
    expect(maskQuery('vitamin d3')).toBe('vitamin d3');
  });

  it('detects codes (never embedded)', () => {
    for (const q of ['fxp-000123', 'ord-26-0001234', 'rx-26-0042', '8901234567890', 'enr-100ml'])
      expect(isIdLike(q)).toBe(true);
    for (const q of ['enrofloxacin', 'vitamin d3', 'gumboro', 'd3'])
      expect(isIdLike(q)).toBe(false);
  });

  it('cursor round-trips and rejects tampering beyond the depth cap', () => {
    expect(decodeCursor(encodeCursor(40))).toBe(40);
    expect(decodeCursor(encodeCursor(100))).toBeNull();
    expect(decodeCursor('not-a-cursor')).toBeNull();
  });
});

describe('mode per type, never per user', () => {
  const products = INDEXES.products;
  const orders = INDEXES.orders;
  it('auto: hybrid for vector types when ready, keyword otherwise; codes keyword', () => {
    expect(resolveMode('auto', products, false, true)).toBe('HYBRID');
    expect(resolveMode('auto', products, false, false)).toBe('KEYWORD');
    expect(resolveMode('auto', products, true, true)).toBe('KEYWORD');
    expect(resolveMode('auto', orders, false, true)).toBe('KEYWORD');
  });
  it('semantic / hybrid on a type without vectors answers keyword', () => {
    expect(resolveMode('semantic', orders, false, true)).toBe('KEYWORD');
    expect(resolveMode('hybrid', products, false, true)).toBe('HYBRID');
    expect(resolveMode('exact', orders, false, true)).toBe('EXACT');
  });
});

describe('searchBody: the ACL sits inside every sub-query (no post_filter)', () => {
  const filters = [{ term: { isPublic: true } }];
  it('hybrid: BM25 bool filter AND kNN pre-filter', () => {
    const body = searchBody({
      def: INDEXES.products,
      mode: 'HYBRID',
      q: 'cough',
      vector: [0.1, 0.2],
      filters,
      from: 0,
      size: 20,
    });
    expect(body).not.toHaveProperty('post_filter');
    const [bm25, knn] = (body.query as { hybrid: { queries: Record<string, never>[] } }).hybrid
      .queries;
    expect(bm25).toMatchObject({ bool: { filter: filters } });
    expect(knn).toMatchObject({
      knn: { embedding: { k: 100, filter: { bool: { filter: filters } } } },
    });
    expect(body._source).not.toContain('embedding');
  });

  it('cards never return owner ACL ids', () => {
    for (const def of Object.values(INDEXES)) {
      expect(def.card).not.toContain('customerUserId');
      expect(def.card).not.toContain('farmerUserId');
      expect(def.card).not.toContain('vetUserId');
      expect(def.card).not.toContain('embedding');
    }
  });
});
