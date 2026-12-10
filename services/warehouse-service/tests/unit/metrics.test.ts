import { describe, expect, it } from 'vitest';

import {
  toDeliveryCost,
  toFulfilment,
  weightBand,
} from '../../src/features/fulfilment/fulfilment.metrics.js';
import type { OrderFactsGroup } from '../../src/features/fulfilment/fulfilment.metrics.repository.js';

const g = (o: Partial<OrderFactsGroup>): OrderFactsGroup => ({
  day: null,
  nodeId: null,
  orders: 0,
  promised: 0,
  onTime: 0,
  otif: 0,
  inFull: 0,
  firstFill: 0,
  perfect: 0,
  split: 0,
  cycleP50Min: null,
  cycleP90Min: null,
  ...o,
});
const range = { from: '2026-12-01', to: '2026-12-03' };
const none = { total: 0, hits: 0 };

describe('D-76 fulfilment metrics', () => {
  it('K6 from promised orders with state; cycle in hours; days filled; nodes merged', () => {
    const r = toFulfilment(
      range,
      {
        cur: [
          g({
            orders: 20,
            promised: 20,
            onTime: 18,
            otif: 17,
            firstFill: 19,
            perfect: 15,
            split: 2,
            cycleP50Min: 300,
            cycleP90Min: 723,
          }),
          g({ day: '2026-12-02', orders: 20, promised: 20, onTime: 18, otif: 17 }),
          g({ nodeId: 'n1', orders: 20, promised: 20, onTime: 18 }),
        ],
        prev: [g({ orders: 10, promised: 10, onTime: 10, otif: 10 })],
        pod: [{ warehouseId: 'n2', total: 4, hits: 3 }],
        prevPod: [],
        attempts: [],
        prevAttempts: [],
        cancels: { total: 50, hits: 1 },
        prevCancels: none,
      },
      'now',
    );
    const m = (k: string) => r.metrics.find((x) => x.key === k);
    expect(m('k6')).toMatchObject({
      value: 90,
      state: 'MAIZE',
      previous: 100,
      numerator: 18,
      denominator: 20,
    });
    expect(m('otif')?.value).toBe(85);
    expect(m('cycleP50Hours')?.value).toBe(5);
    expect(m('cycleP90Hours')?.value).toBe(12.1);
    expect(m('splitOrders')?.value).toBe(10);
    expect(m('cancelBeforePick')?.value).toBe(2);
    expect(m('podCoverage')?.value).toBe(75);
    expect(m('deliveryFailure')?.value).toBeNull();
    expect(r.byDay.map((d) => d.orders)).toEqual([0, 20, 0]);
    expect(r.byNode.map((n) => n.warehouseId)).toEqual(['n1', 'n2']);
    expect(r.byNode[1]).toMatchObject({ orders: 0, onTimePct: null, podPct: 75 });
  });

  it('delivery cost: node totals; trip cost split equally over its shipments; bands', () => {
    const r = toDeliveryCost(
      range,
      [{ nodeId: 'n1', orders: 4 }],
      [
        { tripId: 't1', warehouseId: 'n1', paise: 30_000, shipmentIds: ['s1', 's2', 's3'] },
        { tripId: 't2', warehouseId: 'n1', paise: 5_001, shipmentIds: [] },
      ],
      [
        { shipmentId: 's1', warehouseId: 'n1', orderId: 'o1', weightKg: 20, packType: 'BAG' },
        { shipmentId: 's2', warehouseId: 'n1', orderId: 'o1', weightKg: 30, packType: 'BAG' },
        { shipmentId: 's3', warehouseId: 'n1', orderId: 'o2', weightKg: 600, packType: null },
      ],
      'now',
    );
    expect(r.total).toEqual({ orders: 4, tripCost: 350.01 });
    expect(r.byNode).toEqual([{ warehouseId: 'n1', orders: 4, tripCost: 350.01 }]);
    expect(r.byPack).toEqual([
      { packType: 'BAG', orders: 1, tripCost: 200 },
      { packType: 'NONE', orders: 1, tripCost: 100 },
    ]);
    expect(r.byWeight.find((b) => b.band === 'OVER_500_KG')).toEqual({
      band: 'OVER_500_KG',
      orders: 1,
      tripCost: 100,
    });
    expect([25, 25.1, 100, 500, 501].map(weightBand)).toEqual([
      'UP_TO_25_KG',
      '25_TO_100_KG',
      '25_TO_100_KG',
      '100_TO_500_KG',
      'OVER_500_KG',
    ]);
  });
});
