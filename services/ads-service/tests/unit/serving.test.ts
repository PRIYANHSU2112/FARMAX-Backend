import { describe, expect, it } from 'vitest';

import {
  causesOf,
  farmFor,
  inStockAt,
  shuffled,
} from '../../src/features/serving/serving.rules.js';

const farm = (o: object = {}) => ({
  farmId: 'f1',
  mandalKey: 'WGD:Pedavegi',
  pinCode: '534450',
  productionTypes: ['BROILER'],
  b2c: false,
  primaryNodeId: 'n1',
  backupNodeId: 'n2',
  ...o,
});
const audience = (o: object = {}) => ({
  seatMandals: ['WGD:Pedavegi'],
  ageBands: [],
  productionTypes: [],
  includeB2c: false,
  categoryId: null,
  ...o,
});
const pack = (o: object = {}) => ({
  active: true,
  recalled: false,
  stockNodeIds: ['n2'],
  inStock: true,
  stockSequence: 4,
  ...o,
});

describe('which farm an ad reaches', () => {
  it('mandal, age band, production type and B2C must all match', () => {
    expect(farmFor(audience(), null, [farm()])?.farmId).toBe('f1');
    expect(farmFor(audience({ seatMandals: ['WGD:Other'] }), null, [farm()])).toBeNull();
    expect(farmFor(audience({ ageBands: ['AGE_31_45'] }), null, [farm()])).toBeNull();
    expect(farmFor(audience({ ageBands: ['AGE_31_45'] }), 'AGE_31_45', [farm()])).not.toBeNull();
    expect(farmFor(audience({ productionTypes: ['LAYER'] }), null, [farm()])).toBeNull();
    expect(farmFor(audience(), null, [farm({ b2c: true })])).toBeNull();
    expect(farmFor(audience({ includeB2c: true }), null, [farm({ b2c: true })])).not.toBeNull();
  });

  it('a category ad shows only on its own category screen', () => {
    expect(farmFor(audience({ categoryId: 'c1' }), null, [farm()], 'c2')).toBeNull();
    expect(farmFor(audience({ categoryId: 'c1' }), null, [farm()], 'c1')).not.toBeNull();
  });
});

describe('stock at the depot', () => {
  it('primary or backup depot with stock; never reported → the product card', () => {
    expect(inStockAt(pack(), ['n1', 'n2'], false)).toBe(true);
    expect(inStockAt(pack(), ['n1', null], true)).toBe(false);
    expect(inStockAt(null, ['n1'], true)).toBe(true);
    expect(inStockAt(pack({ stockSequence: 0, inStock: false }), ['n1'], true)).toBe(true);
    expect(inStockAt(pack({ stockNodeIds: [], inStock: false }), ['n1'], true)).toBe(false);
    expect(inStockAt(pack(), [null, null], false)).toBe(true);
  });
});

describe('pause causes (rule 21)', () => {
  const base = {
    current: [],
    hasPack: true,
    state: pack(),
    serveNodeIds: ['n2'],
    licenceValidUntil: '2027-01-01',
    today: '2026-12-21',
    creativeOk: true,
    placementOk: true,
    audienceFarms: 140,
    minAudienceFarms: 25,
  };
  it('all eight conditions met → serving', () => {
    expect(causesOf(base).causes).toEqual([]);
  });
  it('each failing condition gives its cause; ADMIN stays until staff clear it', () => {
    const c = causesOf({
      ...base,
      current: ['ADMIN'],
      state: pack({ stockNodeIds: ['n9'], active: false, recalled: true }),
      licenceValidUntil: '2026-12-20',
      creativeOk: false,
      placementOk: false,
      audienceFarms: 20,
    });
    expect(c.causes).toEqual([
      'STOCK_OUT',
      'PRODUCT',
      'RECALL',
      'LICENCE',
      'CREATIVE',
      'PLACEMENT',
      'AUDIENCE',
      'ADMIN',
    ]);
    expect(causesOf({ ...base, current: ['ADMIN'], admin: false }).causes).toEqual([]);
    expect(causesOf({ ...base, hasPack: false, state: null }).causes).toEqual([]);
  });
});

it('shuffle keeps every item', () => {
  expect(shuffled([1, 2, 3, 4], () => 0).sort()).toEqual([1, 2, 3, 4]);
});
