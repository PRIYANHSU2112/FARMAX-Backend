import { describe, expect, it } from 'vitest';

import {
  assignmentHash,
  checklistItems,
  closureTotals,
  fitIssues,
  isColdPackage,
  legOutcome,
  loadPlanTotals,
  packageM3,
  reorderStops,
  scanOutState,
  type ChecklistFact,
} from '../../src/features/dispatch/dispatch.rules.js';

const ships = (...ids: string[]) => ids.map((shipmentId) => ({ shipmentId }));

describe('assignmentHash (checklist snapshot)', () => {
  const base = { vehicleId: 'v1', driverId: 'd1', carrierId: null, shipments: ships('s1', 's2') };

  it('is stable, ignores shipment order and fits a signed 32-bit Int', () => {
    const h = assignmentHash(base);
    expect(assignmentHash({ ...base, shipments: ships('s2', 's1') })).toBe(h);
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThanOrEqual(0x7fffffff);
  });

  it('changes when the vehicle, driver, carrier or shipments change', () => {
    const h = assignmentHash(base);
    for (const other of [
      { ...base, vehicleId: 'v2' },
      { ...base, driverId: null },
      { ...base, carrierId: 'c1' },
      { ...base, shipments: ships('s1') },
      { ...base, shipments: ships('s1', 's2', 's3') },
    ])
      expect(assignmentHash(other)).not.toBe(h);
  });
});

describe('fitIssues (W11.03)', () => {
  const vehicle = {
    capacityKg: 1000,
    refrigerated: false,
    status: 'ACTIVE',
    eligible: true,
    coldEligible: true,
  };
  const driver = { status: 'ACTIVE', appUser: false, eligible: false, coldEligible: false };
  const shipment = (weightKg: number, coldRequired = false, routeId: string | null = 'r1') => ({
    shipmentNo: `SHP-${String(weightKg)}`,
    weightKg,
    coldRequired,
    routeId,
  });
  const codes = (x: Parameters<typeof fitIssues>[0]) => fitIssues(x).map((i) => i.code);

  it('passes a fitting ambient load; documents are checked only for app drivers', () => {
    expect(
      codes({
        shipments: [shipment(400), shipment(600)],
        routeId: null,
        vehicle,
        driver,
        carrier: null,
      }),
    ).toEqual([]);
  });

  it('flags capacity, cold chain and status', () => {
    expect(
      codes({
        shipments: [shipment(800, true), shipment(300)],
        routeId: null,
        vehicle: { ...vehicle, status: 'MAINTENANCE' },
        driver: { ...driver, status: 'INACTIVE' },
        carrier: null,
      }),
    ).toEqual(['VEHICLE_NOT_ACTIVE', 'OVER_CAPACITY', 'VEHICLE_NOT_COLD', 'DRIVER_NOT_ACTIVE']);
  });

  it('app driver: driver and vehicle documents (cold needs the cold clearance)', () => {
    expect(
      codes({
        shipments: [shipment(100, true)],
        routeId: null,
        vehicle: { ...vehicle, refrigerated: true, coldEligible: false },
        driver: { ...driver, appUser: true, eligible: true, coldEligible: true },
        carrier: null,
      }),
    ).toEqual(['VEHICLE_INELIGIBLE']);
    expect(
      codes({
        shipments: [shipment(100)],
        routeId: null,
        vehicle,
        driver: { ...driver, appUser: true, eligible: false },
        carrier: null,
      }),
    ).toEqual(['DRIVER_INELIGIBLE']);
  });

  it('carrier: status, cold capability (a reefer vehicle covers it), routes (empty list = all)', () => {
    const carrier = { status: 'ACTIVE', coldCapable: false, routeIds: ['r1'] };
    expect(
      codes({
        shipments: [shipment(100, true, 'r2')],
        routeId: null,
        vehicle: null,
        driver: null,
        carrier,
      }),
    ).toEqual(['CARRIER_NOT_COLD', 'CARRIER_ROUTE']);
    expect(
      codes({
        shipments: [shipment(100, true, null)],
        routeId: 'r1',
        vehicle: { ...vehicle, refrigerated: true },
        driver: null,
        carrier,
      }),
    ).toEqual([]);
    expect(
      codes({
        shipments: [shipment(1, false, 'r9')],
        routeId: null,
        vehicle: null,
        driver: null,
        carrier: { ...carrier, routeIds: [], status: 'SUSPENDED' },
      }),
    ).toEqual(['CARRIER_NOT_ACTIVE']);
  });
});

describe('checklistItems (W11.05)', () => {
  const departAt = new Date('2026-12-10T04:00:00.000Z');
  const fact = (f: Partial<ChecklistFact> = {}): ChecklistFact => ({
    shipmentNo: 'SHP-1',
    leg: 1,
    holdActive: false,
    paid: true,
    qcPassedAt: new Date(),
    invoiceDocNo: 'INV-1',
    invoiceMatchesPacked: true,
    ewayRequired: false,
    eway: null,
    ...f,
  });
  const byKey = (items: ReturnType<typeof checklistItems>) =>
    Object.fromEntries(items.map((i) => [i.key, i]));

  it('all green: e-way bill not required, invoice issued', () => {
    const items = checklistItems([fact()], { departAt, transitMinutes: 90, fit: [] });
    expect(items.map((i) => i.key)).toEqual([
      'PAYMENT',
      'QA_RELEASE',
      'PACKING_QC',
      'INVOICE',
      'EWAY_BILL',
      'FIT',
    ]);
    expect(items.every((i) => i.ok)).toBe(true);
    expect(byKey(items).EWAY_BILL?.state).toBe('NOT_REQUIRED');
  });

  it('blocking failures name the shipments; the invoice never blocks (re-issued at depart, leg 1 only)', () => {
    const items = byKey(
      checklistItems(
        [
          fact({ shipmentNo: 'A', paid: false, invoiceMatchesPacked: false }),
          fact({ shipmentNo: 'B', holdActive: true, qcPassedAt: null, invoiceDocNo: null }),
          fact({ shipmentNo: 'C', leg: 2, invoiceDocNo: null }),
        ],
        { departAt, transitMinutes: null, fit: [{ code: 'OVER_CAPACITY', message: 'x' }] },
      ),
    );
    expect(items.PAYMENT).toMatchObject({
      ok: false,
      blocking: true,
      state: 'AWAITING_PAYMENT',
      failing: ['A'],
    });
    expect(items.QA_RELEASE).toMatchObject({ ok: false, state: 'ON_HOLD', failing: ['B'] });
    expect(items.PACKING_QC).toMatchObject({ ok: false, state: 'NOT_PASSED', failing: ['B'] });
    expect(items.INVOICE).toMatchObject({
      ok: true,
      blocking: false,
      state: 'REISSUED_AT_DEPART',
      failing: ['A', 'B'],
    });
    expect(items.FIT).toMatchObject({ ok: false, state: 'FAILED', failing: ['OVER_CAPACITY'] });
  });

  it('e-way bill must stay valid until departure + route transit', () => {
    const at = (min: number) => ({
      refNo: 'EWB-1',
      validUntil: new Date(departAt.getTime() + min * 60_000),
    });
    const run = (eway: ChecklistFact['eway']) =>
      byKey(
        checklistItems([fact({ ewayRequired: true, eway })], {
          departAt,
          transitMinutes: 120,
          fit: [],
        }),
      ).EWAY_BILL;
    expect(run(at(120))).toMatchObject({ ok: true, state: 'ENTERED' });
    expect(run(at(119))).toMatchObject({
      ok: false,
      state: 'MISSING_OR_EXPIRING',
      failing: ['SHP-1'],
    });
    expect(run(null)).toMatchObject({ ok: false, state: 'MISSING_OR_EXPIRING' });
  });
});

describe('scanOutState (W11.06)', () => {
  const pkgs = (shipmentId: string, ...loaded: (string | null)[]) =>
    loaded.map((loadedTripId) => ({ shipmentId, loadedTripId }));

  it('complete only when every shipment is done; no packages is never done', () => {
    const s = scanOutState(
      'T1',
      [{ id: 'a', shipmentNo: 'A', lastOpen: true }],
      pkgs('a', 'T1', 'T1'),
    );
    expect(s).toMatchObject({ complete: true, total: 2, loaded: 2 });
    expect(
      scanOutState('T1', [{ id: 'a', shipmentNo: 'A', lastOpen: true }], pkgs('a', 'T1', null))
        .complete,
    ).toBe(false);
    expect(scanOutState('T1', [{ id: 'a', shipmentNo: 'A', lastOpen: true }], []).complete).toBe(
      false,
    );
    expect(scanOutState('T1', [], []).complete).toBe(false);
  });

  it('split over two trucks: the earlier trip needs one box here; the last open trip needs every box loaded somewhere', () => {
    const boxes = pkgs('a', 'T1', null, null);
    expect(
      scanOutState('T1', [{ id: 'a', shipmentNo: 'A', lastOpen: false }], boxes).shipments[0],
    ).toMatchObject({
      loadedHere: 1,
      loadedElsewhere: 0,
      done: true,
    });
    expect(
      scanOutState(
        'T2',
        [{ id: 'a', shipmentNo: 'A', lastOpen: true }],
        pkgs('a', 'T1', 'T2', null),
      ).complete,
    ).toBe(false);
    expect(
      scanOutState(
        'T2',
        [{ id: 'a', shipmentNo: 'A', lastOpen: true }],
        pkgs('a', 'T1', 'T2', 'T2'),
      ).shipments[0],
    ).toMatchObject({
      loadedHere: 2,
      loadedElsewhere: 1,
      done: true,
    });
  });
});

describe('D-75 W18 fleet rules', () => {
  const box = (l: number | null, w = 50, h = 40) => ({
    lengthCm: l === null ? null : { toString: () => String(l) },
    widthCm: { toString: () => String(w) },
    heightCm: { toString: () => String(h) },
  });

  it('packageM3: cm³ → m³; null when a side is missing; cold = temperature range or shipper', () => {
    expect(packageM3(box(100))).toBe(0.2);
    expect(packageM3(box(null))).toBeNull();
    expect(isColdPackage({ tempMaxC: null, shipperTag: null })).toBe(false);
    expect(isColdPackage({ tempMaxC: '8.0', shipperTag: null })).toBe(true);
    expect(isColdPackage({ tempMaxC: null, shipperTag: 'CS-1' })).toBe(true);
  });

  it('loadPlanTotals: weight, sized volume (unsized counted apart), cold vs ambient', () => {
    const t = loadPlanTotals({
      shipments: [
        { weightKg: 300, coldRequired: true },
        { weightKg: 200, coldRequired: false },
      ],
      packages: [
        { m3: 0.2, cold: true },
        { m3: 0.25, cold: false },
        { m3: null, cold: false },
      ],
      vehicle: { capacityKg: 1000, capacityM3: 1.5, coldCapacityKg: 400 },
    });
    expect(t).toEqual({
      weight: { kg: 500, capacityKg: 1000, pct: 50 },
      volume: { m3: 0.45, capacityM3: 1.5, pct: 30, unsizedPackages: 1 },
      cold: { kg: 300, capacityKg: 400, pct: 75 },
      packages: { total: 3, cold: 1, ambient: 2 },
    });
    const none = loadPlanTotals({
      shipments: [],
      packages: [{ m3: null, cold: false }],
      vehicle: null,
    });
    expect(none.volume).toEqual({ m3: null, capacityM3: null, pct: null, unsizedPackages: 1 });
    expect(none.weight.pct).toBeNull();
  });

  it('fitIssues: volume and cold compartment (cold capacity only on a refrigerated vehicle)', () => {
    const v = {
      capacityKg: 1000,
      refrigerated: true,
      status: 'ACTIVE',
      eligible: true,
      coldEligible: true,
    };
    const s = (weightKg: number, coldRequired: boolean) => ({
      shipmentNo: 'S',
      weightKg,
      coldRequired,
      routeId: null,
    });
    const codes = (x: Partial<Parameters<typeof fitIssues>[0]>) =>
      fitIssues({
        shipments: [s(300, true)],
        routeId: null,
        vehicle: v,
        driver: null,
        carrier: null,
        ...x,
      }).map((i) => i.code);
    expect(codes({ vehicle: { ...v, capacityM3: 1 }, loadM3: 1 })).toEqual([]);
    expect(codes({ vehicle: { ...v, capacityM3: 1 }, loadM3: 1.2 })).toEqual(['OVER_VOLUME']);
    expect(codes({ vehicle: { ...v, capacityM3: null }, loadM3: 50 })).toEqual([]);
    expect(codes({ vehicle: { ...v, coldCapacityKg: 200 } })).toEqual(['OVER_COLD_CAPACITY']);
    expect(codes({ vehicle: { ...v, coldCapacityKg: 200 }, shipments: [s(300, false)] })).toEqual(
      [],
    );
  });

  it('reorderStops: a permutation of the current stops, shipments in drop order', () => {
    const stops = [
      { name: 'A', shipmentId: 's1' },
      { name: 'Waypoint', shipmentId: null },
      { name: 'B', shipmentId: 's2' },
      { name: 'A again', shipmentId: 's1' },
    ];
    expect(reorderStops(stops, [2, 1, 0, 3])).toEqual({
      stops: [stops[2], stops[1], stops[0], stops[3]],
      shipmentOrder: ['s2', 's1'],
    });
    expect(reorderStops(stops, [0, 1, 2])).toBeNull();
    expect(reorderStops(stops, [0, 0, 1, 2])).toBeNull();
    expect(reorderStops(stops, [0, 1, 2, 4])).toBeNull();
  });

  it('legOutcome + closureTotals: a decision or a later leg counts as returned; difference per boxes and shipments', () => {
    expect(legOutcome({ status: 'DELIVERED', laterLeg: false, decision: null })).toEqual({
      outcome: 'DELIVERED',
      returned: false,
    });
    expect(legOutcome({ status: 'FULFILLED', laterLeg: false, decision: null }).outcome).toBe(
      'DELIVERED',
    );
    expect(legOutcome({ status: 'DELIVERY_FAILED', laterLeg: false, decision: null })).toEqual({
      outcome: 'FAILED',
      returned: false,
    });
    expect(
      legOutcome({ status: 'DELIVERY_FAILED', laterLeg: false, decision: 'REATTEMPT' }),
    ).toEqual({ outcome: 'FAILED', returned: true });
    expect(legOutcome({ status: 'DELIVERED', laterLeg: true, decision: null })).toEqual({
      outcome: 'FAILED',
      returned: true,
    });
    expect(
      legOutcome({ status: 'RETURNED_TO_WAREHOUSE', laterLeg: false, decision: null }),
    ).toEqual({ outcome: 'FAILED', returned: true });
    expect(legOutcome({ status: 'OUT_FOR_DELIVERY', laterLeg: false, decision: null })).toEqual({
      outcome: 'PENDING',
      returned: false,
    });

    const delivered = { packages: 3, outcome: 'DELIVERED' as const, returned: false };
    const failed = { packages: 2, outcome: 'FAILED' as const, returned: false };
    const rows = [delivered, failed, { packages: 1, outcome: 'PENDING' as const, returned: false }];
    expect(closureTotals(rows)).toEqual({
      packages: { loaded: 6, delivered: 3, failed: 2, returned: 0, pending: 1, difference: 3 },
      shipments: { loaded: 3, delivered: 1, failed: 1, returned: 0, pending: 1, difference: 2 },
      balanced: false,
    });
    expect(closureTotals([delivered, { ...failed, returned: true }]).balanced).toBe(true);
    expect(closureTotals([]).balanced).toBe(true);
  });
});
