import { describe, expect, it } from 'vitest';

import {
  type FallbackStrategy,
  type RankBy,
  type RoutingNode,
  type RoutingOrder,
  type RoutingRuleV1,
  evaluateRouting,
} from '../index.js';

/** D-80 P5: the LOWEST_COST rule rank and fallback. */
const order: RoutingOrder = {
  pinCode: '534211',
  district: null,
  stateCode: '37',
  lat: 16.7,
  lng: 81.1,
  value: null,
  weightKg: null,
  categoryIds: [],
  coldRequired: false,
  temperatureClasses: ['AMB'],
  hazardous: false,
};
const node = (warehouseId: string, o: Partial<RoutingNode> = {}): RoutingNode => ({
  warehouseId,
  type: 'DEPOT',
  equipment: [],
  covered: true,
  routable: true,
  throttled: false,
  coldChain: true,
  lat: 16.7,
  lng: 81.1,
  priority: 1,
  stockUnits: 10,
  fullStock: true,
  dispatchWithinHours: null,
  ...o,
});
const decide = (
  nodes: RoutingNode[],
  strategy: FallbackStrategy,
  rules: RoutingRuleV1[] = [],
  o: RoutingOrder = order,
) => evaluateRouting(rules, { strategy, nodeIds: [], centralWarehouseId: null }, o, nodes);
const rule = (rankBy: RankBy): RoutingRuleV1 => ({
  id: 'r1',
  name: 'Coastal',
  priority: 1,
  conditions: [],
  primaryWarehouseId: 'near',
  fallbackWarehouseIds: ['cheap'],
  rankBy,
  gates: {},
  isEnabled: true,
});
const near = node('near', { costPaise: 30_000 });
const cheap = node('cheap', { lat: 17.2, costPaise: 14_875 });
const unknown = node('unknown', { lat: 16.8 });

describe('LOWEST_COST routing (D-80)', () => {
  it('fallback: cheapest first, unknown cost last, and every usable node may be combined', () => {
    const d = decide([near, unknown, cheap], 'LOWEST_COST');
    expect(d.ordered).toEqual(['cheap', 'near', 'unknown']);
    expect(d.cheapestOf).toEqual(d.ordered);
    expect(decide([near, unknown, cheap], 'NEXT_NEAREST')).toMatchObject({
      ordered: ['near', 'unknown', 'cheap'],
      cheapestOf: [],
    });
  });

  it('a paused, over-cap or not covering warehouse is never used', () => {
    const d = decide(
      [
        near,
        node('paused', { routable: false, costPaise: 1 }),
        node('full', { throttled: true, costPaise: 1 }),
        node('far', { covered: false, costPaise: 1 }),
      ],
      'LOWEST_COST',
    );
    expect(d.ordered).toEqual(['near']);
  });

  it('cold order: by cost, a depot without cold storage stays (normal items ship apart)', () => {
    const dry = node('dry', { coldChain: false, costPaise: 1 });
    const cold = { ...order, coldRequired: true };
    expect(decide([near, dry], 'LOWEST_COST', [], cold).ordered).toEqual(['dry', 'near']);
    expect(decide([near, dry], 'NEXT_NEAREST', [], cold).ordered).toEqual(['near']);
  });

  it('an admin rule wins over the fallback; ranked by cost it may combine its own warehouses', () => {
    const byRule = (r: RankBy) => decide([near, cheap, unknown], 'LOWEST_COST', [rule(r)]);
    expect(byRule('PRIORITY').ordered.slice(0, 2)).toEqual(['near', 'cheap']);
    expect(byRule('PRIORITY').cheapestOf).toEqual([]);
    expect(byRule('LOWEST_COST').ordered.slice(0, 2)).toEqual(['cheap', 'near']);
    expect(byRule('LOWEST_COST').cheapestOf).toEqual(['cheap', 'near']);
  });
});
