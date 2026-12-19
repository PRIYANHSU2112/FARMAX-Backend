import { randomUUID } from 'node:crypto';

import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CostingUnit } from '../../src/adapters/warehouse-client.js';
import {
  DB_URL,
  buildTestApp,
  call,
  data,
  orderFees,
  reasonOf,
  staff,
  warehouse,
} from './harness.js';

/**
 * D-80 P8 real delivery cost: the nightly job (idempotent, two runs at once, fee counted once per
 * order, paid statements), the margin report and the monthly suggestions. Dates are in 2031, so
 * rows of other suites never mix in.
 */
let app: FastifyInstance;
const NOW = new Date('2031-03-05T21:00:00.000Z');
const RATES = '/admin/logistics/delivery-rates';
const MARGIN = '/admin/logistics/delivery-margin?from=2031-02-01&to=2031-02-28';
const maker = staff(['delivery_rates.view', 'delivery_rates.manage']);
const checker = staff(['delivery_rates.view', 'delivery_rates.approve']);
const reader = staff(['delivery_margin.view']);
const CODE = `IT_${randomUUID().slice(0, 8).toUpperCase()}`;
const [W1, W2, V1, V2, V3] = Array.from({ length: 5 }, () => randomUUID()) as [
  string,
  string,
  string,
  string,
  string,
];
const order = (full = 20_000, collected = full, tierCode: string | null = null) => {
  const orderId = randomUUID();
  orderFees.set(orderId, { orderId, tierCode, fullFeePaise: full, collectedPaise: collected });
  return orderId;
};
const unit = (
  completedAt: string,
  orders: string[],
  o: Partial<CostingUnit> = {},
): CostingUnit => ({
  id: randomUUID(),
  no: `TRP-${randomUUID().slice(0, 6)}`,
  warehouseId: W1,
  completedAt,
  vehicleId: V1,
  vehicleTypeCode: CODE,
  driverType: 'EMPLOYEE',
  expensePaise: null,
  gpsKm: 80,
  shipments: orders.map((orderId) => ({ shipmentId: randomUUID(), orderId, pinCode: '911001' })),
  ...o,
});
interface Amounts {
  key: string;
  label: string | null;
  orders: number;
  deliveries: number;
  trips: number;
  fullFeePaise: number;
  discountPaise: number;
  collectedPaise: number;
  tripCostPaise: number;
  splitCostPaise: number;
  marginPaise: number;
  tripsWithoutCost: number;
}
interface Suggestion {
  suggestionId: string;
  warehouseId: string;
  suggestedBasePaise: number;
}

describe.skipIf(DB_URL === undefined)('D-80 P8 trip cost, margin, suggestions', () => {
  const db = () => app.diContainer.resolve('db');
  const svc = () => app.diContainer.resolve('deliveryCostsService');
  const o1 = order();
  const o2 = order(20_000, 0, 'GOLD');
  const partnerTrip = unit('2031-02-11T10:00:00.000Z', [order()], {
    vehicleId: V2,
    driverType: 'PARTNER',
    gpsKm: 0,
  });
  let vehicleTypeId: string;

  beforeAll(async () => {
    app = await buildTestApp();
    // The report is cached for an hour; these tests read it right after a change.
    app.diContainer.register({
      cache: asValue({
        getOrSet: (_k: string, _t: number, load: () => unknown) => load(),
      } as never),
    });
    const t = await call(app, 'POST', `${RATES}/vehicle-types`, maker, {
      code: CODE,
      name: 'IT small truck',
      maxGrams: 750_000,
      maxKm: 200,
      minDrops: 14,
    });
    expect(t.statusCode, t.body).toBe(201);
    vehicleTypeId = data<{ id: string }>(t).id;
    const card = {
      vehicleTypeId,
      kind: 'NORMAL',
      basePaise: 6_000,
      includedGrams: 20_000,
      perKmPaise: 1_400,
      routeShareBp: 2_500,
      perExtraKgPaise: 200,
    };
    const cost = {
      vehicleTypeId,
      perKmPaise: 1_400,
      driverPaise: 80_000,
      helperPaise: 50_000,
      tollsPaise: 20_000,
      routeKm: 120,
      drops: 12,
    };
    expect((await call(app, 'POST', `${RATES}/cards`, maker, card)).statusCode).toBe(201);
    expect((await call(app, 'POST', `${RATES}/costs`, maker, cost)).statusCode).toBe(201);
    const pub = await call(app, 'POST', `${RATES}/publishes`, maker, { reason: 'IT trip costing' });
    expect(pub.statusCode, pub.body).toBe(201);
    const id = data<{ publishId: string }>(pub).publishId;
    const ok = await call(app, 'POST', `${RATES}/publishes/${id}/approve`, checker, {});
    expect(ok.statusCode, ok.body).toBe(200);
    const v = await db().lgxDeliveryRatePublish.findUniqueOrThrow({ where: { id } });
    expect(v.snapshot).toMatchObject({
      vehicleTypes: expect.arrayContaining([
        expect.objectContaining({ code: CODE, minDrops: 14 }),
      ]) as unknown,
    });

    await db().lgxDeliveryLane.createMany({
      data: [W1, W2].map((warehouseId) => ({
        warehouseId,
        pinCode: '911001',
        roadKm: 25,
        deliveryDays: 2,
        laneVersion: 1,
      })),
    });
    warehouse.costing.TRIP = [
      // One vehicle, two trips on 10 Feb (India time); order 1 comes on both (split shipment).
      unit('2031-02-10T06:00:00.000Z', [o1, o2]),
      unit('2031-02-10T12:00:00.000Z', [order(), o1], { gpsKm: 40, expensePaise: 12_000 }),
      partnerTrip,
      unit('2031-02-12T10:00:00.000Z', [order()], { vehicleId: V3, vehicleTypeCode: null }),
      // Warehouse 2: five full routes of 80 km with 16 buyers 25 km away (PDF example).
      ...Array.from({ length: 5 }, (_, i) =>
        unit(
          `2031-02-1${String(i + 3)}T10:00:00.000Z`,
          Array.from({ length: 16 }, () => order()),
          { warehouseId: W2, vehicleId: V3 },
        ),
      ),
    ];
    warehouse.costing.COURIER = [
      unit('2031-02-20T10:00:00.000Z', [order()], {
        vehicleId: null,
        vehicleTypeCode: null,
        driverType: null,
        gpsKm: 0,
        expensePaise: 4_500,
      }),
    ];
    await db().lgxEarningStatement.create({
      data: {
        statementNo: `IT-${randomUUID().slice(0, 12)}`,
        driverId: randomUUID(),
        driverType: 'PARTNER',
        date: new Date('2031-02-11'),
        status: 'APPROVED',
        lines: [
          { type: 'BASE', tripId: partnerTrip.id, amountPaise: 60_000 },
          { type: 'KM', tripId: partnerTrip.id, amountPaise: 35_000 },
          { type: 'ASSET_LOSS', tripId: partnerTrip.id, amountPaise: -5_000 },
        ],
      },
    });
  });
  afterAll(async () => {
    const ids = [...warehouse.costing.TRIP, ...warehouse.costing.COURIER].map((u) => u.id);
    warehouse.costing = { TRIP: [], COURIER: [] };
    const mine = { warehouseId: { in: [W1, W2] } };
    await db().lgxDeliveryFact.deleteMany({ where: { tripCostId: { in: ids } } });
    await db().lgxTripCost.deleteMany({ where: { id: { in: ids } } });
    await db().lgxRateSuggestion.deleteMany({ where: mine });
    await db().lgxDeliveryLane.deleteMany({ where: mine });
    await db().lgxDeliveryRateCard.deleteMany({ where: { vehicleTypeId } });
    await db().lgxVehicleTypeCost.deleteMany({ where: { vehicleTypeId } });
    await db().lgxVehicleType.deleteMany({ where: { id: vehicleTypeId } });
    await db().lgxEarningStatement.deleteMany({ where: { date: new Date('2031-02-11') } });
    await app.close();
  });

  const report = async (groupBy: string) => {
    const r = await call(app, 'GET', `${MARGIN}&groupBy=${groupBy}`, reader);
    expect(r.statusCode, r.body).toBe(200);
    return data<{ totals: Amounts; groups: Amounts[]; costedUntil: string }>(r);
  };
  const group = async (groupBy: string, key: string) =>
    (await report(groupBy)).groups.find((g) => g.key === key);

  it('runs 3 times at once and again: one row per trip, the fee once per order', async () => {
    await Promise.all(Array.from({ length: 3 }, () => svc().run(NOW)));
    const again = await svc().run(NOW);
    expect(again).toMatchObject({ trips: 9, courier: 1, paid: 0, suggestions: 0 });
    const ids = [...warehouse.costing.TRIP, ...warehouse.costing.COURIER].map((u) => u.id);
    expect(await db().lgxTripCost.count({ where: { id: { in: ids } } })).toBe(10);
    const facts = await db().lgxDeliveryFact.findMany({ where: { orderId: o1 } });
    expect(facts).toHaveLength(2);
    expect(facts.filter((f) => f.carriesFee)).toHaveLength(1);
    expect(facts.reduce((n, f) => n + f.fullFeePaise, 0)).toBe(20_000);
  });

  it('margin: day cost shared by the trips, tolls replaced, partner = statement, split cost', async () => {
    // Trip 1: 80 km × ₹14 + ½ × ₹1,500 = ₹1,870. Trip 2: 40 × 14 + ½ × 1,300 + ₹120 tolls = ₹1,330.
    // Partner ₹950 (statement without the asset loss), courier ₹45, one trip of unknown cost.
    expect(await group('warehouse', W1)).toMatchObject({
      orders: 6,
      deliveries: 7,
      trips: 5,
      fullFeePaise: 120_000,
      discountPaise: 20_000,
      collectedPaise: 100_000,
      tripCostPaise: 187_000 + 133_000 + 95_000 + 4_500,
      splitCostPaise: 66_500,
      marginPaise: 100_000 - 419_500,
      tripsWithoutCost: 1,
    });
    expect(await group('vehicle', 'COURIER')).toMatchObject({ orders: 1, tripCostPaise: 4_500 });
    expect(await group('vehicle', 'UNKNOWN')).toMatchObject({ orders: 1, tripsWithoutCost: 1 });
    expect(await group('tier', 'GOLD')).toMatchObject({ orders: 1, collectedPaise: 0 });
    const month = await report('month');
    expect(month.groups).toHaveLength(1);
    expect(month.groups[0]).toMatchObject({ ...month.totals, key: '2031-02' });
    expect(month.costedUntil).toBe('2031-02-17T10:00:00.000Z');
    const pins = await report('pin');
    expect(pins.groups.reduce((n, g) => n + g.tripCostPaise, 0)).toBe(pins.totals.tripCostPaise);
  });

  it('a late toll and a changed fee are picked up by the next night', async () => {
    const u = warehouse.costing.TRIP[0];
    if (u === undefined) throw new Error('no trip');
    u.expensePaise = 30_000; // instead of the ₹100 tolls share
    orderFees.set(o2, { orderId: o2, tierCode: 'GOLD', fullFeePaise: 20_000, collectedPaise: 500 });
    await svc().run(NOW);
    expect(await group('warehouse', W1)).toMatchObject({
      collectedPaise: 100_500,
      tripCostPaise: 419_500 + 20_000,
    });
  });

  it('guards: other permission 403, range over 92 days 422', async () => {
    expect((await call(app, 'GET', MARGIN, maker)).statusCode).toBe(403);
    const wide = '/admin/logistics/delivery-margin?from=2031-01-01&to=2031-12-31';
    expect((await call(app, 'GET', wide, reader)).statusCode).toBe(422);
    expect((await call(app, 'GET', `${RATES}/suggestions`, reader)).statusCode).toBe(403);
  });

  it('suggestion: one per month and vehicle; 10 applies → one, into a warehouse draft row only', async () => {
    const list = await call(app, 'GET', `${RATES}/suggestions?month=2031-02`, maker);
    const rows = data<Suggestion[]>(list).filter((s) => [W1, W2].includes(s.warehouseId));
    // Warehouse 1 had fewer than 5 trips of this vehicle type.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      month: '2031-02',
      warehouseId: W2,
      vehicleName: 'IT small truck',
      trips: 5,
      stops: 80,
      routeKm: 80,
      drops: 16,
      costPerDropPaise: 16_375,
      avgFeePaise: 20_000,
      currentRouteShareBp: 2_500,
      suggestedRouteShareBp: 2_000,
      // 60 + 163.75 − 200 + 25 km × ₹14 × 5 % = 41.25 → ₹42
      suggestedBasePaise: 4_200,
      suggestedMinDrops: 14,
      status: 'OPEN',
    });
    const id = rows[0]?.suggestionId ?? '';
    const tries = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `${RATES}/suggestions/${id}/apply`, maker, { reason: 'Route was real' }),
      ),
    );
    expect(tries.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(tries.filter((r) => reasonOf(r) === 'ALREADY_DECIDED')).toHaveLength(9);
    const costs = await db().lgxVehicleTypeCost.findMany({ where: { vehicleTypeId } });
    expect(costs.find((c) => c.warehouseId === W2)).toMatchObject({ routeKm: 80, drops: 16 });
    expect(costs.find((c) => c.warehouseId === null)).toMatchObject({ routeKm: 120, drops: 12 });
    const cards = await db().lgxDeliveryRateCard.findMany({ where: { vehicleTypeId } });
    expect(cards.find((c) => c.warehouseId === W2)).toMatchObject({
      routeShareBp: 2_000,
      basePaise: 4_200,
      perKmPaise: 1_400,
    });
    expect(cards.find((c) => c.warehouseId === null)).toMatchObject({ routeShareBp: 2_500 });
    // Draft only: the published version still has the all-warehouse row alone.
    const live = await app.diContainer.resolve('deliveryRatesService').publishedRates();
    expect(live?.cards.filter((c) => c.vehicleCode === CODE)).toHaveLength(1);
    expect(await svc().run(NOW)).toMatchObject({ suggestions: 0 });
  });

  it('a second month edits the warehouse row; dismiss changes nothing', async () => {
    const s = await db().lgxRateSuggestion.findFirstOrThrow({ where: { warehouseId: W2 } });
    const copy = (month: string, routeKm: number) =>
      db().lgxRateSuggestion.create({
        data: {
          ...s,
          id: randomUUID(),
          month: new Date(month),
          routeKm,
          status: 'OPEN',
          decidedBy: null,
          decidedAt: null,
          decisionReason: null,
        },
      });
    const [next, bad] = await Promise.all([copy('2031-03-01', 90), copy('2031-04-01', 400)]);
    const apply = await call(app, 'POST', `${RATES}/suggestions/${next.id}/apply`, maker, {
      reason: 'Own price this time',
      basePaise: 5_000,
    });
    expect(apply.statusCode, apply.body).toBe(200);
    const dismiss = await call(app, 'POST', `${RATES}/suggestions/${bad.id}/dismiss`, maker, {
      reason: 'Festival month',
    });
    expect(data<{ status: string }>(dismiss).status).toBe('DISMISSED');
    const own = { vehicleTypeId, warehouseId: W2 };
    expect(await db().lgxVehicleTypeCost.findMany({ where: own })).toMatchObject([{ routeKm: 90 }]);
    expect(await db().lgxDeliveryRateCard.findMany({ where: own })).toMatchObject([
      { basePaise: 5_000 },
    ]);
    const audit = await db().lgxAuditLog.findFirst({
      where: { action: 'delivery_rates.suggestion_applied', targetId: next.id },
    });
    expect(audit).not.toBeNull();
  });
});
