import { describe, expect, it } from 'vitest';

import {
  firstSaleDays,
  primaryNode,
  toCohorts,
  toFarms,
  toGrowth,
  toLiquidity,
  toMarketplace,
  toRx,
  toSelfService,
} from '../../../src/features/orders/orders.metrics.js';
import type { GmvDay } from '../../../src/features/orders/orders.types.js';

const day = (
  date: string,
  channel: string,
  orders: number,
  gmv: string,
  priceChecked = orders,
  priceOk = priceChecked,
): GmvDay => ({ date, channel, orders, gmv, priceChecked, priceOk });

const byKey = <T extends { key: string }>(metrics: T[], key: string) =>
  metrics.find((m) => m.key === key);

describe('marketplace metrics (D-76)', () => {
  const m = toMarketplace(
    { from: '2026-12-01', to: '2026-12-03' },
    [
      day('2026-11-29', 'APP', 2, '1000.00'),
      day('2026-12-01', 'APP', 3, '1500.30'),
      day('2026-12-01', 'WEB', 1, '99.70', 1, 0),
      day('2026-12-03', 'ASSISTED', 1, '400.00', 0, 0),
    ],
    'now',
  );

  it('gives GMV, orders and AOV against the period before', () => {
    expect(m.previous).toEqual({ from: '2026-11-28', to: '2026-11-30' });
    expect(byKey(m.metrics, 'gmv')).toMatchObject({ value: 2000, previous: 1000, changePct: 100 });
    expect(byKey(m.metrics, 'orders')).toMatchObject({ value: 5, previous: 2, changePct: 150 });
    expect(byKey(m.metrics, 'aov')).toMatchObject({ value: 400, previous: 500, changePct: -20 });
  });

  it('K1 counts checked orders only, with target and state', () => {
    expect(byKey(m.metrics, 'k1')).toMatchObject({
      kpi: 'K1',
      value: 75,
      numerator: 3,
      denominator: 4,
      target: 99,
      state: 'DANGER',
      previous: 100,
    });
  });

  it('lists every day of the range and the channel mix', () => {
    expect(m.byDay).toEqual([
      { date: '2026-12-01', orders: 4, gmv: 1600 },
      { date: '2026-12-02', orders: 0, gmv: 0 },
      { date: '2026-12-03', orders: 1, gmv: 400 },
    ]);
    expect(m.byChannel).toEqual([
      { channel: 'APP', orders: 3, gmv: 1500.3 },
      { channel: 'WEB', orders: 1, gmv: 99.7 },
      { channel: 'ASSISTED', orders: 1, gmv: 400 },
    ]);
  });

  it('no orders: zero GMV, no AOV, K1 no data', () => {
    const empty = toMarketplace({ from: '2026-12-01', to: '2026-12-01' }, [], 'now');
    expect(byKey(empty.metrics, 'gmv')).toMatchObject({ value: 0, changePct: null });
    expect(byKey(empty.metrics, 'aov')?.value).toBeNull();
    expect(byKey(empty.metrics, 'k1')).toMatchObject({ value: null, state: 'NO_DATA' });
  });
});

describe('growth metrics (D-76)', () => {
  const rows = [
    day('2025-12-01', 'APP', 1, '100.00'),
    day('2025-12-05', 'APP', 1, '900.00'),
    day('2026-11-02', 'APP', 2, '300.00'),
    day('2026-11-20', 'WEB', 1, '700.00'),
    day('2026-12-01', 'APP', 1, '450.00'),
    day('2026-12-02', 'WEB', 1, '150.00'),
  ];

  it('this month compares month to date: MoM, YoY, channel share', () => {
    const g = toGrowth('2026-12', rows, '2026-12-02', 'now');
    expect(g.throughDay).toBe(2);
    expect(byKey(g.metrics, 'gmv')).toMatchObject({ value: 600, previous: 300, changePct: 100 });
    expect(byKey(g.metrics, 'gmvYoy')).toMatchObject({ value: 600, previous: 100, changePct: 500 });
    expect(byKey(g.metrics, 'aov')).toMatchObject({ value: 300, previous: 150 });
    expect(g.byChannel).toEqual([
      { channel: 'APP', orders: 1, gmv: 450, sharePct: 75 },
      { channel: 'WEB', orders: 1, gmv: 150, sharePct: 25 },
    ]);
  });

  it('shows 13 whole months, oldest first', () => {
    const g = toGrowth('2026-12', rows, '2026-12-02', 'now');
    expect(g.byMonth).toHaveLength(13);
    expect(g.byMonth[0]).toEqual({ month: '2025-12', orders: 2, gmv: 1000 });
    expect(g.byMonth[11]).toEqual({ month: '2026-11', orders: 3, gmv: 1000 });
    expect(g.byMonth[12]).toEqual({ month: '2026-12', orders: 2, gmv: 600 });
    expect(g.byMonth[5]).toEqual({ month: '2026-05', orders: 0, gmv: 0 });
  });

  it('a past month compares whole months', () => {
    const g = toGrowth('2026-11', rows, '2026-12-02', 'now');
    expect(g.throughDay).toBeNull();
    expect(byKey(g.metrics, 'gmv')).toMatchObject({ value: 1000, previous: 0, changePct: null });
  });
});

describe('D-76 Phase 3 builders', () => {
  it('primaryNode: most lines, then most units, then the lower id; none = null', () => {
    expect(primaryNode([])).toBeNull();
    expect(
      primaryNode([
        { warehouseId: 'b', qty: 1 },
        { warehouseId: 'a', qty: 5 },
        { warehouseId: 'b', qty: 1 },
      ]),
    ).toBe('b');
    expect(
      primaryNode([
        { warehouseId: 'b', qty: 3 },
        { warehouseId: 'a', qty: 2 },
      ]),
    ).toBe('b');
    expect(
      primaryNode([
        { warehouseId: 'b', qty: 2 },
        { warehouseId: 'a', qty: 2 },
      ]),
    ).toBe('a');
  });

  it('toFarms: per-farm spend vs the month before, concentration, M12 GMV retention', () => {
    const f = toFarms(
      '2026-12',
      7,
      [
        { month: '2026-12', farms: 4, orders: 10, gmv: '1000.00', topGmv: '600.00' },
        { month: '2026-11', farms: 2, orders: 2, gmv: '400.00', topGmv: '300.00' },
      ],
      { farms: 10, repeat: 4, crossCategory: 1, medianDays: 12.5 },
      [
        { cohort: '2026-01', age: 0, farms: 3, streak: 3, gmv: '500.00' },
        { cohort: '2026-01', age: 11, farms: 1, streak: 0, gmv: '250.00' },
      ],
      'now',
    );
    expect(byKey(f.metrics, 'activeFarms')?.value).toBe(7);
    expect(byKey(f.metrics, 'spendPerFarm')).toMatchObject({
      value: 250,
      previous: 200,
      changePct: 25,
    });
    expect(byKey(f.metrics, 'ordersPerFarm')).toMatchObject({ value: 2.5, previous: 1 });
    expect(byKey(f.metrics, 'repeatRate')?.value).toBe(40);
    expect(byKey(f.metrics, 'crossCategory')?.value).toBe(25);
    expect(byKey(f.metrics, 'daysToSecond')?.value).toBe(12.5);
    expect(byKey(f.metrics, 'gmvRetention')?.value).toBe(50);
    expect(byKey(f.metrics, 'concentration')).toMatchObject({ value: 60, previous: 75 });
    expect(f.byMonth).toHaveLength(13);
    expect(f.byMonth.at(-1)).toMatchObject({ month: '2026-12', farms: 4, spendPerFarm: 250 });
    expect(f.byMonth[0]).toMatchObject({ month: '2025-12', farms: 0, spendPerFarm: null });
  });

  it('toFarms: no cohort 11 months back = no retention; a cohort that stopped = 0 %', () => {
    const none = toFarms(
      '2026-12',
      0,
      [],
      { farms: 0, repeat: 0, crossCategory: 0, medianDays: null },
      [],
      'now',
    );
    expect(byKey(none.metrics, 'gmvRetention')?.value).toBeNull();
    expect(byKey(none.metrics, 'repeatRate')?.value).toBeNull();
    const stopped = toFarms(
      '2026-12',
      0,
      [],
      { farms: 1, repeat: 0, crossCategory: 0, medianDays: null },
      [{ cohort: '2026-01', age: 0, farms: 2, streak: 2, gmv: '100.00' }],
      'now',
    );
    expect(byKey(stopped.metrics, 'gmvRetention')?.value).toBe(0);
  });

  it('toCohorts: 12 cohorts, retained / every-month / GMV % of month 0; territory oldest vs newest', () => {
    const c = toCohorts(
      '2026-12',
      [
        { cohort: '2026-10', age: 0, farms: 4, streak: 4, gmv: '400.00' },
        { cohort: '2026-10', age: 1, farms: 2, streak: 2, gmv: '300.00' },
        { cohort: '2026-10', age: 2, farms: 2, streak: 1, gmv: '100.00' },
      ],
      [
        { kind: 'district', key: 'West Godavari', cohort: '2026-02', size: 4, active: 1 },
        { kind: 'district', key: 'West Godavari', cohort: '2026-11', size: 2, active: 2 },
        { kind: 'node', key: null, cohort: '2026-05', size: 3, active: 0 },
      ],
      'now',
    );
    expect(c.cohorts).toHaveLength(12);
    expect(c.cohorts[0]?.cohort).toBe('2026-01');
    const oct = c.cohorts.find((x) => x.cohort === '2026-10')!;
    expect(oct.size).toBe(4);
    expect(oct.cells[2]).toMatchObject({ retainedPct: 50, everyMonthPct: 25, gmvPct: 25 });
    expect(c.cohorts.find((x) => x.cohort === '2026-12')).toMatchObject({ size: 0, cells: [] });
    expect(c.territory).toEqual([
      {
        kind: 'district',
        key: 'West Godavari',
        oldest: { cohort: '2026-02', size: 4, retainedPct: 25 },
        newest: { cohort: '2026-11', size: 2, retainedPct: 100 },
      },
      {
        kind: 'node',
        key: null,
        oldest: { cohort: '2026-05', size: 3, retainedPct: 0 },
        newest: null,
      },
    ]);
  });

  it('toLiquidity, toRx (K4 on rupees), toSelfService (K9)', () => {
    const l = toLiquidity(
      [
        { categoryId: 'a', active: 8, sold: 2 },
        { categoryId: null, active: 2, sold: 0 },
      ],
      'now',
    );
    expect(byKey(l.metrics, 'liquidity')?.value).toBe(20);
    expect(l.byCategory[0]?.pct).toBe(25);
    expect(byKey(l.metrics, 'daysToFirstSale')).toMatchObject({ value: null, numerator: 0 });

    // #14: listing → first order; never sold and first orders over a year ago are left out.
    const now = new Date('2026-12-10T00:00:00Z');
    const d = (s: string) => new Date(s);
    const days = firstSaleDays(
      [
        { variantId: 'a', listedAt: d('2026-12-01T00:00:00Z') },
        { variantId: 'b', listedAt: d('2026-11-01T00:00:00Z') },
        { variantId: 'c', listedAt: d('2026-11-01T00:00:00Z') },
        { variantId: 'd', listedAt: d('2025-01-01T00:00:00Z') },
        { variantId: 'e', listedAt: d('2026-12-05T00:00:00Z') },
      ],
      new Map([
        ['a', d('2026-12-03T12:00:00Z')],
        ['b', d('2026-11-11T00:00:00Z')],
        ['d', d('2025-06-01T00:00:00Z')],
        ['e', d('2026-12-04T00:00:00Z')],
      ]),
      now,
    );
    expect(days).toEqual([2.5, 10, 0]);
    expect(byKey(toLiquidity([], 'now', days).metrics, 'daysToFirstSale')).toMatchObject({
      value: 2.5,
      numerator: 3,
    });

    const r = toRx(
      { from: '2026-12-01', to: '2026-12-10' },
      { pharmaGmv: '1000.00', rxGmv: '300.00' },
      { pharmaGmv: '0', rxGmv: '0' },
      { blocked: 4, routed: 1 },
      'now',
    );
    expect(byKey(r.metrics, 'k4')).toMatchObject({ value: 30, state: 'MAIZE', previous: null });
    expect(byKey(r.metrics, 'rxRouted')?.value).toBe(25);
    expect(r.previous).toEqual({ from: '2026-11-21', to: '2026-11-30' });

    const k9 = toSelfService(
      { from: '2026-12-10', to: '2026-12-10' },
      { orders: 10, assisted: 1, ticketed: 1 },
      { orders: 0, assisted: 0, ticketed: 0 },
      'now',
    );
    expect(byKey(k9.metrics, 'k9')).toMatchObject({
      value: 80,
      numerator: 8,
      denominator: 10,
      state: 'LEAF',
    });
  });
});
