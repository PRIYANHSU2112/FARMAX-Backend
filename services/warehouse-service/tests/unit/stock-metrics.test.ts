import { describe, expect, it } from 'vitest';

import { toCoa } from '../../src/features/fulfilment/fulfilment.metrics.js';
import type { PositionRisk } from '../../src/features/stock/stock.metrics.repository.js';
import {
  mergeStockouts,
  toDepth,
  toStockRisk,
  toVendors,
  toWriteOff,
} from '../../src/features/stock/stock.metrics.js';

const range = { from: '2026-12-01', to: '2026-12-10' };
const asOf = '2026-12-10T10:00:00.000Z';
const m = <T extends { key: string }>(r: { metrics: T[] }, key: string) =>
  r.metrics.find((x) => x.key === key);

const positions: PositionRisk = {
  sorFlaggedUnits: 12,
  sorFlaggedValue: '1200.50',
  sorUnsoldUnits: 30,
  sorUnsoldValue: '3000.00',
  t1Units: 7,
  t1Value: '700.10',
  t2Units: 5,
  t2Value: '500.20',
  t3Units: 10,
  t3Value: '1000.30',
  deadUnits: 4,
  deadValue: '400.00',
  deadSkus: 2,
  dueUnits: 6,
  dueValue: '600.00',
  dueSkus: 1,
  unpricedUnits: 3,
};
const zero = { sold: 0, left: 0, remaining: 0 };

describe('D-76 stock metrics', () => {
  it('stock risk: K14 over finished units, 60-day sell-through, ladder in exact paise', () => {
    const r = toStockRisk(
      range,
      {
        positions,
        sold: { units: 8, value: '800.00' },
        bands: [
          { band: 'D0_30', received: 40, issued: 0 },
          { band: 'D31_60', received: 10, issued: 9 },
          { band: 'D91_180', received: 50, issued: 20 },
        ],
        k14: { sold: 30, left: 5, remaining: 45 },
        k14Prev: { sold: 7, left: 0, remaining: 3 },
        expiryWriteOffs: { units: 2, value: '150.00' },
        expiryWriteOffsPrev: { units: 0, value: '0' },
        stockouts: [
          { warehouseId: 'a', skuDays: 3, skus: 2 },
          { warehouseId: 'b', skuDays: 9, skus: 1 },
        ],
        stockoutsPrev: [],
      },
      asOf,
    );
    expect(m(r, 'k14')).toMatchObject({
      value: 37.5,
      previous: 70,
      numerator: 30,
      denominator: 80,
      target: 70,
      state: 'DANGER',
    });
    // D31_60 is excluded (too young); only D91_180 is old enough.
    expect(m(r, 'sellThrough60')).toMatchObject({ value: 40, numerator: 20, denominator: 50 });
    expect(m(r, 'nearExpiryValue')?.value).toBe(2200.6);
    expect(m(r, 'consignmentFlagged')?.value).toBe(1200.5);
    expect(m(r, 'expiryWriteOffValue')?.value).toBe(150);
    expect(m(r, 'stockoutSkuDays')?.value).toBe(12);
    expect(r.consignment).toEqual([
      { slice: 'UNSOLD', units: 30, value: 3000 },
      { slice: 'FLAGGED', units: 12, value: 1200.5 },
      { slice: 'SOLD', units: 8, value: 800 },
    ]);
    expect(r.sellThrough.map((b) => b.band)).toEqual([
      'D0_30',
      'D31_60',
      'D61_90',
      'D91_180',
      'D181_PLUS',
    ]);
    expect(r.sellThrough.find((b) => b.band === 'D61_90')).toEqual({
      band: 'D61_90',
      received: 0,
      issued: 0,
      pct: null,
    });
    expect(r.stockouts[0]?.warehouseId).toBe('b');
  });

  it('K14 with nothing finished is NO_DATA', () => {
    const r = toStockRisk(
      range,
      {
        positions,
        sold: { units: 0, value: '0' },
        bands: [],
        k14: zero,
        k14Prev: zero,
        expiryWriteOffs: { units: 0, value: '0' },
        expiryWriteOffsPrev: { units: 0, value: '0' },
        stockouts: [],
        stockoutsPrev: [],
      },
      asOf,
    );
    expect(m(r, 'k14')).toMatchObject({ value: null, state: 'NO_DATA' });
  });

  it('stock-outs today add one SKU-day per SKU out now', () => {
    expect(
      mergeStockouts(
        [{ warehouseId: 'a', skuDays: 3, skus: 2 }],
        [
          { warehouseId: 'a', skus: 4 },
          { warehouseId: 'c', skus: 1 },
        ],
      ),
    ).toEqual([
      { warehouseId: 'a', skuDays: 7, skus: 4 },
      { warehouseId: 'c', skuDays: 1, skus: 1 },
    ]);
  });

  it('K5 at last PO cost for FARMX only; SOR counted unvalued; any write-off is danger', () => {
    const costs = new Map([['n1:v1', '125.50']]);
    const r = toWriteOff(
      range,
      [
        {
          warehouseId: 'n1',
          variantId: 'v1',
          ownerType: 'FARMX',
          fromStatus: 'DAMAGED',
          units: 4,
          events: 1,
        },
        {
          warehouseId: 'n1',
          variantId: 'v2',
          ownerType: 'FARMX',
          fromStatus: 'AVAILABLE',
          units: 2,
          events: 1,
        },
        {
          warehouseId: 'n1',
          variantId: 'v1',
          ownerType: 'SOR',
          fromStatus: 'DAMAGED',
          units: 3,
          events: 2,
        },
      ],
      [
        {
          warehouseId: 'n1',
          variantId: 'v1',
          ownerType: 'FARMX',
          fromStatus: 'DAMAGED',
          units: 1,
          events: 1,
        },
      ],
      costs,
      asOf,
    );
    expect(m(r, 'k5')).toMatchObject({
      value: 502,
      previous: 125.5,
      numerator: 4,
      target: 0,
      state: 'DANGER',
      unit: 'INR',
    });
    expect(m(r, 'writeOffUnits')).toMatchObject({ value: 9, previous: 1 });
    expect(m(r, 'unvaluedUnits')?.value).toBe(5);
    expect(r.byNode).toEqual([{ warehouseId: 'n1', units: 9, value: 502, unvaluedUnits: 5 }]);
    expect(r.byReason).toContainEqual({
      ownerType: 'SOR',
      fromStatus: 'DAMAGED',
      units: 3,
      value: 0,
      unvaluedUnits: 3,
    });

    const clean = toWriteOff(range, [], [], costs, asOf);
    expect(m(clean, 'k5')).toMatchObject({ value: 0, state: 'LEAF' });
    // Only unvalued write-offs: ₹ 0 but still danger.
    const unvalued = toWriteOff(
      range,
      [
        {
          warehouseId: 'n2',
          variantId: 'v9',
          ownerType: 'SOR',
          fromStatus: 'DAMAGED',
          units: 1,
          events: 1,
        },
      ],
      [],
      costs,
      asOf,
    );
    expect(m(unvalued, 'k5')).toMatchObject({ value: 0, state: 'DANGER' });

    // D-77: SOR / JIT loss at the vendor LOSS payable ₹ (per node); down = NOT_AVAILABLE.
    const sor = {
      warehouseId: 'n2',
      variantId: 'v9',
      ownerType: 'SOR',
      fromStatus: 'DAMAGED',
      units: 3,
      events: 1,
    };
    const paid = toWriteOff(range, [sor], [], costs, asOf, {
      cur: [
        { warehouseId: 'n2', amountPaise: 113400, qty: 2 },
        { warehouseId: 'n3', amountPaise: 5000, qty: 1 },
      ],
      prev: [],
    });
    expect(m(paid, 'k5')).toMatchObject({ value: 1184, previous: 0 });
    expect(m(paid, 'sorLossValue')).toMatchObject({ value: 1184, available: true });
    expect(m(paid, 'unvaluedUnits')?.value).toBe(1);

    // D-84: units already booked as a loss (an earlier month here) are destroyed at ₹0, not "unvalued".
    const booked = { ...sor, ownerType: 'LOSS_BOOKED', fromStatus: 'QUARANTINED' };
    const destroyed = toWriteOff(range, [booked], [], costs, asOf);
    expect(m(destroyed, 'k5')?.value).toBe(0);
    expect(m(destroyed, 'unvaluedUnits')?.value).toBe(0);
    expect(paid.byNode).toContainEqual({ warehouseId: 'n3', units: 0, value: 50, unvaluedUnits: 0 });
    const down = toWriteOff(range, [sor], [], costs, asOf, { cur: null, prev: null });
    expect(m(down, 'sorLossValue')).toMatchObject({ available: false, value: null });
  });

  it('vendors: new / churned, M1 and M12 cohorts, GMV retention, top-20 % concentration', () => {
    const fact = (vendorId: string, month: string, gmv: string) => ({
      vendorId,
      month,
      units: 1,
      gmv,
    });
    const first = (vendorId: string, firstMonth: string, days: number) => ({
      vendorId,
      name: vendorId.toUpperCase(),
      firstMonth,
      createdAt: new Date('2025-01-01T00:00:00Z'),
      firstAt: new Date(Date.parse('2025-01-01T00:00:00Z') + days * 86_400_000),
    });
    const r = toVendors(
      '2026-12',
      [
        // a: started 2026-01 (cohort 11 months before), active in 2026-12 with more GMV.
        fact('a', '2026-01', '100.00'),
        fact('a', '2026-12', '150.00'),
        // b: started 2026-01, gone by 2026-12.
        fact('b', '2026-01', '100.00'),
        // c: started 2026-11, active again in 2026-12 (M1 retained).
        fact('c', '2026-11', '10.00'),
        fact('c', '2026-12', '20.00'),
        // d: started 2026-11, churned in 2026-12.
        fact('d', '2026-11', '5.00'),
        // e: new in 2026-12.
        fact('e', '2026-12', '30.00'),
        // f: a big vendor active in 2026-12 since 2025-06.
        fact('f', '2026-11', '500.00'),
        fact('f', '2026-12', '800.00'),
      ],
      [
        first('a', '2026-01', 10),
        first('b', '2026-01', 20),
        first('c', '2026-11', 30),
        first('d', '2026-11', 40),
        first('e', '2026-12', 5),
        first('f', '2025-06', 1),
      ],
      asOf,
    );
    expect(m(r, 'activeVendors')).toMatchObject({ value: 4, previous: 3 });
    expect(m(r, 'newVendors')?.value).toBe(1);
    expect(m(r, 'existingVendors')?.value).toBe(3);
    expect(m(r, 'churnedVendors')?.value).toBe(1);
    expect(m(r, 'retentionM1')).toMatchObject({ value: 50, numerator: 1, denominator: 2 });
    expect(m(r, 'retentionM12')).toMatchObject({ value: 50, numerator: 1, denominator: 2 });
    expect(m(r, 'gmvRetention')?.value).toBe(75);
    // 4 active → top 1 (f: 800 of 1000).
    expect(m(r, 'concentration')?.value).toBe(80);
    // First sales in 2026-01…2026-12: a 10, b 20, c 30, d 40, e 5 → median 20 (f started 2025-06).
    expect(m(r, 'daysToFirstSale')?.value).toBe(20);
    expect(r.top[0]).toMatchObject({ vendorId: 'f', name: 'F', gmv: 800, sharePct: 80 });
    expect(r.byMonth).toHaveLength(13);
    const jan = r.cohorts.find((c) => c.cohort === '2026-01');
    expect(jan?.size).toBe(2);
    expect(jan?.cells).toHaveLength(12);
    expect(jan?.cells[11]).toMatchObject({ age: 11, vendors: 1, retainedPct: 50, gmvPct: 75 });
  });

  it('depth: PINs of one node set share a row; empty cells and weighted median', () => {
    const r = toDepth(
      [
        { nodes: ['n1'], pins: 3, samplePins: ['500001'] },
        { nodes: ['n1', 'n2'], pins: 1, samplePins: ['500009'] },
      ],
      [
        { warehouseId: 'n1', rootCategoryId: 'feed', variantIds: ['v1', 'v2'] },
        { warehouseId: 'n2', rootCategoryId: 'feed', variantIds: ['v2', 'v3'] },
        { warehouseId: 'n2', rootCategoryId: 'vaccine', variantIds: ['v7'] },
      ],
      ['feed', 'vaccine'],
      asOf,
    );
    expect(r.rows[0]).toMatchObject({ nodes: ['n1'], rootCategoryId: 'vaccine', skus: 0, pins: 3 });
    expect(r.rows.find((x) => x.nodes.length === 2 && x.rootCategoryId === 'feed')?.skus).toBe(3);
    expect(m(r, 'pinsServed')?.value).toBe(4);
    expect(m(r, 'emptyCells')).toMatchObject({ value: 37.5, numerator: 3, denominator: 8 });
    // Cells sorted: 0 (×3), 1 (×1), 2 (×3), 3 (×1) → the 4th of 8 cells has 1 SKU.
    expect(m(r, 'medianSkus')?.value).toBe(1);
  });

  it('K3 per consignment by node, with the previous period', () => {
    const r = toCoa(
      range,
      [
        { warehouseId: 'n1', total: 3, hits: 2 },
        { warehouseId: 'n2', total: 1, hits: 1 },
      ],
      [{ warehouseId: 'n1', total: 2, hits: 2 }],
      asOf,
    );
    expect(m(r, 'k3')).toMatchObject({
      value: 75,
      previous: 100,
      numerator: 3,
      denominator: 4,
      target: 100,
      state: 'DANGER',
    });
    expect(r.byNode[0]).toEqual({ warehouseId: 'n1', consignments: 3, complete: 2, pct: 66.7 });
  });
});
