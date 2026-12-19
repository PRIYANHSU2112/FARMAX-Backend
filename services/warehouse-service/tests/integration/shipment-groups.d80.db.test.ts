import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DB_URL,
  buildTestApp,
  call,
  data,
  deliver,
  inventoryReservations,
  randomCode,
  randomPinBase,
  staff,
} from './harness.js';

/**
 * D-80 P5: an order's cold-chain and normal items ship apart from the same warehouse, each shipment
 * carries FarmX's estimated delivery cost, and routing can rank warehouses by that cost.
 */
const VERSION = 900_000 + Math.floor(Math.random() * 90_000);
/** ₹1,000 a day over 10 drops + ₹5 per km; every class of goods. */
const rates = {
  version: VERSION,
  settings: {
    minFeePaise: 4_900,
    warehouseMinFeePaise: {},
    volumetricDivisor: 5_000_000,
    bulkKg: 5_000,
    defaultGrams: 1_000,
    defaultGramsByCategory: {},
    fuel: { basePaise: 9_000, stepPaise: 300, stepBp: 200, currentPaise: null },
    failedDeliveryBp: 6_000,
    handlingPaise: 3_000,
    latePenaltyPaise: 100_000,
    roadFactorBp: 13_000,
    baseDeliveryDays: 2,
    kmPerExtraDay: 100,
  },
  vehicleTypes: [
    {
      code: 'SMALL_TRUCK',
      name: 'Small truck',
      maxGrams: 500_000,
      maxKm: null,
      coldCapable: true,
      isCourier: false,
      warehouseIds: null,
    },
  ],
  cards: ['NORMAL', 'COLD'].map((kind) => ({
    vehicleCode: 'SMALL_TRUCK',
    warehouseId: null,
    kind,
    basePaise: 10_000,
    includedGrams: 0,
    perKmPaise: 1_000,
    routeShareBp: 10_000,
    perExtraKgPaise: 100,
    distanceBands: [],
  })),
  courier: [],
  bulk: [],
  costs: [
    {
      vehicleCode: 'SMALL_TRUCK',
      warehouseId: null,
      perKmPaise: 500,
      driverPaise: 100_000,
      helperPaise: 0,
      tollsPaise: 0,
      routeKm: 80,
      drops: 10,
    },
  ],
};

describe.skipIf(DB_URL === undefined)('D-80 P5 shipment groups + delivery cost', () => {
  let app: FastifyInstance;
  const admin = staff([
    'warehouse.view',
    'warehouse.configure',
    'warehouse.create',
    'fulfilment.view',
    'fulfilment.manage',
    'fulfilment.reallocate',
    'routing.manage',
  ]);
  const PIN = String(randomPinBase() + 11);
  const [FEED, VACCINE] = [randomUUID(), randomUUID()];
  let W1 = '';
  let W2 = '';

  const depot = async (km: number, lat: number) => {
    const id = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', admin, {
        code: randomCode('dg'),
        name: 'IT Groups',
        type: 'DEPOT',
        addressLine: 'NH-16',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: PIN,
        temperatureClasses: ['AMB', 'CC_REF'],
      }),
    ).id;
    await call(app, 'POST', `/admin/warehouses/${id}/service-areas`, admin, {
      expectedVersion: 0,
      stateCode: '37',
      district: 'Eluru',
      priority: 'HIGH',
      pins: [PIN],
    });
    await app.diContainer.resolve('db').wmsWarehouse.update({
      where: { id },
      data: { status: 'ACTIVE', isAllocatable: true, latitude: lat, longitude: 81 },
    });
    await deliver(app, 'logistics.delivery_lanes_changed.v1', {
      warehouseId: id,
      laneVersion: 1,
      chunk: 1,
      of: 1,
      lanes: [{ pinCode: PIN, roadKm: km, deliveryDays: 2, outOfRoutePaise: 0, estimated: false }],
    });
    return id;
  };
  const shipments = async (orderId: string) =>
    (await app.diContainer.resolve('fulfilmentRepository').shipmentsOfOrder(orderId))
      .filter((s) => s.status !== 'CANCELLED')
      .sort((a, b) => Number(a.coldRequired) - Number(b.coldRequired));
  const place = async () => {
    const orderId = randomUUID();
    await deliver(app, 'order.placed.v1', {
      orderId,
      orderNo: `ORD-26-${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`,
      userId: randomUUID(),
      farmId: randomUUID(),
      grandTotal: '1000.00',
      paymentDueAt: new Date().toISOString(),
      shipTo: { name: 'Lakshmi', district: 'Eluru', pinCode: PIN },
    });
    return orderId;
  };
  const committed = (orderId: string, reservationId: string, warehouseId = W1) =>
    deliver(app, 'inventory.reservation_committed.v1', {
      reservationId,
      orderRef: orderId,
      recovered: false,
      lines: [
        { warehouseId, variantId: FEED, qty: 4 },
        { warehouseId, variantId: VACCINE, qty: 10 },
      ],
    });

  beforeAll(async () => {
    app = await buildTestApp();
    for (const [variantId, temperatureClass, weightGrams] of [
      [FEED, 'AMB', 25_000],
      [VACCINE, 'CC_REF', 100],
    ] as const)
      await deliver(app, 'product.variant_created.v1', {
        variantId,
        productId: randomUUID(),
        sku: `DG-${variantId.slice(0, 6)}`,
        barcode: null,
        productName: 'IT groups',
        variantName: 'pack',
        manufacturerName: null,
        packSize: '1',
        packUnit: 'PC',
        isPrescriptionRequired: false,
        temperatureClass,
        shelfLifeMonths: null,
        isActive: true,
        categoryId: randomUUID(),
        categoryPath: [randomUUID()],
        brandId: randomUUID(),
        brandName: 'IT',
        hsnCode: '2309',
        gstRate: '0.00',
        weightGrams,
        minOrderQty: 1,
        maxOrderQty: null,
        version: 1,
      });
    await deliver(app, 'logistics.delivery_rates_published.v1', {
      version: VERSION,
      publishedAt: new Date().toISOString(),
      rates,
    });
    W1 = await depot(60, 16.5);
    W2 = await depot(5, 16.9);
  });
  afterAll(async () => {
    const db = app.diContainer.resolve('db');
    await db.wmsDeliveryRates.deleteMany({ where: { version: VERSION } });
    await db.wmsDeliveryLane.deleteMany({ where: { warehouseId: { in: [W1, W2] } } });
    await db.wmsWarehouse.updateMany({
      where: { id: { in: [W1, W2] } },
      data: { status: 'INACTIVE', isAllocatable: false },
    });
    await app.close();
  });

  it('one warehouse, two shipments (normal, cold) with cost and km; the event ×10 adds none', async () => {
    const [orderId, reservationId] = [await place(), randomUUID()];
    await Promise.all(Array.from({ length: 10 }, () => committed(orderId, reservationId)));
    const rows = await shipments(orderId);
    expect(rows.map((s) => [s.coldRequired, s.lines.map((l) => l.variantId)])).toEqual([
      [false, [FEED]],
      [true, [VACCINE]],
    ]);
    // Feed: 100 of 500 kg takes 20 % of the day (₹200) + 60 km × ₹5; vaccine: one drop in ten.
    expect(rows.map((s) => [s.estimatedCostPaise, Number(s.roadKm)])).toEqual([
      [50_000, 60],
      [40_000, 60],
    ]);

    // A partial release of the vaccine only touches the cold shipment.
    await deliver(app, 'inventory.reservation_released.v1', {
      reservationId,
      orderRef: orderId,
      scope: 'PARTIAL',
      lines: [{ warehouseId: W1, variantId: VACCINE, qty: 3 }],
    });
    const after = await shipments(orderId);
    expect(after.map((s) => s.lines[0]?.cancelledQty)).toEqual([0, 3]);

    // Moving the order to another warehouse keeps the two groups apart there too.
    inventoryReservations.answer = { ok: true, replayed: false };
    const moved = await call(
      app,
      'POST',
      `/admin/wms/fulfilment/orders/${orderId}/allocate`,
      admin,
      { warehouseId: W2, reason: 'Nearer warehouse' },
    );
    expect(data<{ status: string }>(moved).status, moved.body).toBe('COMPLETED');
    expect(
      (await shipments(orderId)).map((s) => [s.warehouseId, s.coldRequired, s.lines[0]?.qty]),
    ).toEqual([
      [W2, false, 4],
      [W2, true, 7],
    ]);
  });

  it('a mixed shipment made before this change is not duplicated by a re-sent event', async () => {
    const [orderId, reservationId] = [await place(), randomUUID()];
    const db = app.diContainer.resolve('db');
    await committed(orderId, reservationId);
    const [normal, cold] = await shipments(orderId);
    await db.wmsShipmentLine.deleteMany({ where: { shipmentId: normal?.id ?? '' } });
    await db.wmsShipment.delete({ where: { id: normal?.id ?? '' } });
    await app.diContainer.resolve('runInTransaction')((tx) =>
      app.diContainer.resolve('fulfilmentRepository').addLine(tx, {
        shipmentId: cold?.id ?? '',
        lineNo: 2,
        variantId: FEED,
        qty: 4,
        orderLineNo: null,
      }),
    );
    await committed(orderId, reservationId);
    expect(await shipments(orderId)).toHaveLength(1);
  });

  it('the database refuses a second open shipment of the same group', async () => {
    const [orderId, reservationId] = [await place(), randomUUID()];
    await committed(orderId, reservationId);
    const [normal] = await shipments(orderId);
    await expect(
      app.diContainer.resolve('db').wmsShipment.create({
        data: {
          shipmentNo: `IT-${randomUUID().slice(0, 12)}`,
          orderId,
          warehouseId: normal?.warehouseId ?? '',
          coldRequired: false,
        },
      }),
    ).rejects.toThrow(/Unique constraint/);
  });

  it('a LOWEST_COST rule ranks by delivery cost, and by the listed order when no cost is known', async () => {
    const saved = await call(app, 'POST', '/admin/wms/routing/rules', admin, {
      name: `Cheapest ${PIN}`,
      conditions: [{ type: 'PIN_LIST', pins: [PIN] }],
      primaryWarehouseId: W1,
      fallbackWarehouseIds: [W2],
      rankBy: 'LOWEST_COST',
      isDraft: true,
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const id = data<{ id: string }>(saved).id;
    const winner = async () => {
      const res = await call(app, 'POST', '/admin/wms/routing/simulate', admin, {
        pinCode: PIN,
        stateCode: '37',
        district: 'Eluru',
        lines: [{ variantId: FEED, qty: 1 }],
        includeDrafts: true,
        ruleIds: [id],
      });
      expect(res.statusCode, res.body).toBe(200);
      return data<{ decision: { winner: { id: string } | null } }>(res).decision.winner?.id;
    };
    expect(await winner()).toBe(W2); // 5 km beats 60 km
    const db = app.diContainer.resolve('db');
    await db.wmsDeliveryLane.deleteMany({ where: { warehouseId: { in: [W1, W2] } } });
    expect(await winner()).toBe(W1);
    await db.wmsRoutingRule.update({ where: { id }, data: { deletedAt: new Date() } });
  });
});
