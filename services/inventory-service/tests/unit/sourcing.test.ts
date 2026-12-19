import { describe, expect, it } from 'vitest';

import {
  type ShipmentCostFn,
  type SourcingNode,
  planLowestCost,
  shipmentsOf,
} from '../../src/features/reservations/reservations.sourcing.js';

const node = (warehouseId: string, km: number, days = 1, hasColdChain = true): SourcingNode => ({
  warehouseId,
  hasColdChain,
  km,
  days,
});
const line = (variantId: string, qty: number, coldChain = false) => ({ variantId, qty, coldChain });
const stock = (rows: Record<string, Record<string, number>>) => (w: string, v: string) =>
  rows[w]?.[v] ?? 0;
/** ₹100 per shipment + ₹2 per km. */
const costs = (nodes: SourcingNode[]): ShipmentCostFn => {
  const km = new Map(nodes.map((n) => [n.warehouseId, n.km]));
  return (w) => 10_000 + (km.get(w) ?? 0) * 200;
};
const rules = { handlingPaise: 3_000, latePenaltyPaise: 50_000, maxWarehouses: 3 };
const at = (plan: ReturnType<typeof planLowestCost>) =>
  plan?.map((a) => `${a.variantId}:${a.warehouseId}:${String(a.qty)}`) ?? null;

describe('planLowestCost (D-80 P5)', () => {
  it('PDF case: two shipments (A+B, C) beat the three of "nearest first"', () => {
    const nodes = [node('W1', 10), node('W2', 15), node('W3', 45)];
    const has = stock({ W1: { A: 9 }, W2: { A: 9, B: 9 }, W3: { C: 9 } });
    const plan = planLowestCost(
      [line('A', 1), line('B', 1), line('C', 1)],
      nodes,
      has,
      costs(nodes),
      rules,
    );
    expect(at(plan)).toEqual(['A:W2:1', 'B:W2:1', 'C:W3:1']);
  });

  it('two near depots beat one far warehouse that holds everything', () => {
    const nodes = [node('D1', 20), node('D2', 30), node('CENTRAL', 600)];
    const has = stock({ D1: { A: 5 }, D2: { B: 5 }, CENTRAL: { A: 50, B: 50 } });
    const plan = planLowestCost([line('A', 2), line('B', 2)], nodes, has, costs(nodes), rules);
    expect(at(plan)).toEqual(['A:D1:2', 'B:D2:2']);
    // Split not allowed → the one warehouse that has it all.
    const single = { ...rules, maxWarehouses: 1 };
    expect(
      at(planLowestCost([line('A', 2), line('B', 2)], nodes, has, costs(nodes), single)),
    ).toEqual(['A:CENTRAL:2', 'B:CENTRAL:2']);
  });

  it('a line is split only when no warehouse holds it in full', () => {
    const nodes = [node('W1', 1), node('W2', 2), node('W3', 3)];
    expect(
      at(
        planLowestCost(
          [line('A', 12)],
          nodes,
          stock({ W1: { A: 5 }, W2: { A: 10 } }),
          costs(nodes),
          rules,
        ),
      ),
    ).toEqual(['A:W1:5', 'A:W2:7']);
    expect(
      at(
        planLowestCost(
          [line('A', 12)],
          nodes,
          stock({ W1: { A: 5 }, W2: { A: 10 }, W3: { A: 12 } }),
          costs(nodes),
          rules,
        ),
      ),
    ).toEqual(['A:W3:12']);
  });

  it('cold from one depot and normal from another is not an extra split', () => {
    const nodes = [node('COLD', 30), node('DRY', 5, 1, false)];
    const has = stock({ COLD: { V: 5, F: 5 }, DRY: { V: 5, F: 5 } });
    const plan = planLowestCost(
      [line('V', 1, true), line('F', 1)],
      nodes,
      has,
      costs(nodes),
      rules,
    );
    expect(at(plan)).toEqual(['V:COLD:1', 'F:DRY:1']);
    const shipments = shipmentsOf(
      plan ?? [],
      (v) => v === 'V',
      (w) => ({ km: nodes.find((n) => n.warehouseId === w)?.km ?? 0, days: 1 }),
      costs(nodes),
    );
    expect(shipments).toMatchObject([
      { warehouseId: 'COLD', temperatureGroup: 'COLD', roadKm: 30, costPaise: 16_000 },
      { warehouseId: 'DRY', temperatureGroup: 'NORMAL', roadKm: 5, costPaise: 11_000 },
    ]);
  });

  it('a late plan loses to one on time; ties go to fewer shipments, then the nearest', () => {
    const late = [node('CHEAP', 10, 4), node('FAST', 40, 1)];
    const both = stock({ CHEAP: { A: 1 }, FAST: { A: 1 } });
    expect(at(planLowestCost([line('A', 1)], late, both, costs(late), rules))).toEqual([
      'A:FAST:1',
    ]);
    const flat: ShipmentCostFn = () => 10_000;
    const near = [node('FAR', 9), node('NEAR', 8)];
    const same = stock({ FAR: { A: 1 }, NEAR: { A: 1 } });
    expect(at(planLowestCost([line('A', 1)], near, same, flat, rules))).toEqual(['A:NEAR:1']);
  });

  it('no plan when stock is short, or a cost is unknown', () => {
    const nodes = [node('W1', 1)];
    const has = stock({ W1: { A: 1 } });
    expect(planLowestCost([line('A', 2)], nodes, has, costs(nodes), rules)).toBeNull();
    expect(planLowestCost([line('A', 1)], nodes, has, () => null, rules)).toBeNull();
  });

  it('50 lines over 10 warehouses (175 sets) stay well under the request budget', () => {
    const nodes = Array.from({ length: 10 }, (_, i) => node(`W${String(i)}`, i + 1));
    const lines = Array.from({ length: 50 }, (_, i) => line(`V${String(i)}`, 1));
    const started = performance.now();
    expect(planLowestCost(lines, nodes, () => 5, costs(nodes), rules)).toHaveLength(50);
    expect(performance.now() - started).toBeLessThan(100);
  });
});
