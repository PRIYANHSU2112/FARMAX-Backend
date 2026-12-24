import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import {
  DB_URL,
  INTERNAL_TOKEN,
  accounting,
  appLogins,
  buildTestApp,
  call,
  data,
  deliver,
  errorOf,
  inventoryCutover,
  orderService,
  outbox,
  productFacts,
  customer,
  randomCode,
  staff,
} from './harness.js';
import { FulfilmentFloor } from '../../src/features/fulfilment/fulfilment.floor.js';
import { invoiceLinesHash } from '../../src/features/fulfilment/index.js';

/** D-57b Phase 4a: route master, fleet, trips, weighbridge, gate-out (issue), pings, W3.08, W3.19. */
let app: FastifyInstance;
const ALL = [
  'warehouse.view',
  'warehouse.configure',
  'warehouse.create',
  'inventory.view',
  'inventory.receive',
  'inventory.pick',
  'quality.hold_release',
  'fulfilment.view',
  'fulfilment.manage',
  'logistics.fleet_manage',
  'logistics.dispatch_assign',
  'logistics.consignment_view',
  'logistics.assets_manage',
];
const admin = staff(ALL);
const A = randomUUID();
const TAG = randomUUID().slice(0, 4).toUpperCase();
const PIN = '534007';
let W = '';
let bins: string[] = [];
let doorId = '';

const facts = (variantId: string) => ({
  variantId,
  productId: randomUUID(),
  sku: `DP-${variantId.slice(0, 4)}`,
  barcode: null,
  productName: 'Broiler Starter 50 kg',
  variantName: 'Broiler Starter 50 kg',
  manufacturerName: null,
  packSize: '50.000',
  packUnit: 'KG',
  isPrescriptionRequired: false,
  temperatureClass: 'AMB',
  shelfLifeMonths: 12,
  isActive: true,
  categoryId: randomUUID(),
  categoryPath: [randomUUID()],
  brandId: randomUUID(),
  brandName: 'NutriFarm',
  hsnCode: '2309',
  gstRate: '5.00',
  weightGrams: 50_000,
  minOrderQty: 1,
  maxOrderQty: null,
  version: 1,
});

/** An order of `qty` A, picked and waiting to be packed (PACKING). */
const toPacking = async (qty: number, buyer: string = randomUUID()) => {
  const orderId = randomUUID();
  const orderNo = `ORD-26-${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
  const reservationId = randomUUID();
  orderService.facts.set(orderId, {
    orderId,
    orderNo,
    userId: buyer,
    farmId: randomUUID(),
    channel: 'APP',
    status: 'CONFIRMED',
    fulfilmentStage: null,
    paymentStatus: 'PAID',
    paymentMethod: 'ONLINE',
    refundStatus: 'NONE',
    customerPoRef: null,
    deliveryPromise: null,
    placedAt: new Date().toISOString(),
    paidAt: new Date().toISOString(),
    confirmedAt: new Date().toISOString(),
    totals: { grandTotal: '500.00' },
    customer: {
      name: 'Sita Devi',
      phone: '+919999911111',
      farmName: 'Devi Farms',
      farmCode: 'FARM-77',
      gstin: null,
    },
    shipTo: {
      name: 'Sita Devi',
      phone: '+919999911111',
      line1: 'Plot 4',
      line2: null,
      landmark: null,
      village: 'Bhimadole',
      mandal: null,
      district: 'Eluru',
      stateCode: '37',
      pinCode: PIN,
      latitude: 16.8,
      longitude: 81.26,
      formatted: 'Plot 4, Bhimadole',
    },
    lines: [
      {
        lineNo: 1,
        variantId: A,
        productId: randomUUID(),
        sku: 'DP',
        name: 'Broiler Starter',
        temperatureClass: 'AMB',
        qty,
        cancelledQty: 0,
        unitPrice: '50.00',
        lineTotal: (50 * qty).toFixed(2),
      },
    ],
    payment: {
      method: 'ONLINE',
      instrument: 'upi',
      providerRefMasked: '••••9876',
      capturedAt: new Date().toISOString(),
    },
    version: 1,
  });
  await deliver(app, 'order.placed.v1', {
    orderId,
    orderNo,
    userId: buyer,
    farmId: randomUUID(),
    grandTotal: '500.00',
    paymentDueAt: new Date().toISOString(),
    shipTo: { name: 'Sita Devi', district: 'Eluru', pinCode: PIN },
  });
  await deliver(app, 'order.paid.v1', {
    orderId,
    orderNo,
    reservationId,
    paymentId: randomUUID(),
    amount: '500.00',
  });
  await deliver(app, 'inventory.reservation_committed.v1', {
    reservationId,
    orderRef: orderId,
    recovered: false,
    lines: [{ warehouseId: W, variantId: A, qty }],
  });
  await deliver(app, 'order.confirmed.v1', {
    orderId,
    orderNo,
    reservationId,
    confirmedAt: new Date().toISOString(),
    lines: [{ lineNo: 1, variantId: A, qty }],
  });
  const [s] = await app.diContainer.resolve('fulfilmentRepository').shipmentsOfOrder(orderId);
  const sid = s?.id ?? '';
  expect(
    (await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/allocations`, admin, {})).statusCode,
  ).toBe(201);
  expect(
    (
      await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/tasks`, admin, {
        assigneeUserId: admin,
      })
    ).statusCode,
  ).toBe(201);
  await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pick`, admin, {});
  await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pick/complete`, admin);
  return { orderId, orderNo, reservationId, shipmentId: sid, routeId: s?.routeId ?? null };
};

/** Pack (as given), QC and stage → READY_TO_DISPATCH. */
const finish = async (sid: string, packages: object[]) => {
  const packed = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pack`, admin, {
    packages,
  });
  expect(packed.statusCode, packed.body).toBe(200);
  await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/qc`, admin, {
    checks: ['qty_match', 'batch_match', 'packaging', 'labels'].map((key) => ({
      key,
      passed: true,
    })),
  });
  const staged = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/stage`, admin, {});
  expect(data<{ status: string }>(staged).status).toBe('READY_TO_DISPATCH');
};

/** An order of `qty` A, taken all the way to READY_TO_DISPATCH. */
const readyShipment = async (qty: number) => {
  const r = await toPacking(qty);
  await finish(r.shipmentId, [{ packageType: 'BAG', count: qty }]);
  return r;
};

/** These tests cover the pre-D-75 depart rules: mark the trip as an old one (flowVersion 0). */
const legacyTrip = async (id: string) => {
  await app.diContainer.resolve('db').wmsTrip.update({ where: { id }, data: { flowVersion: 0 } });
};

describe.skipIf(DB_URL === undefined)('D-57b dispatch against Postgres', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await app.diContainer.resolve('db').wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    await app.diContainer.resolve('db').wmsShelfLifeRule.deleteMany({});
    inventoryCutover.mode = 'WMS';
    productFacts.set(A, facts(A));
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', admin, {
        code: randomCode('dp'),
        name: 'IT Dispatch Hub',
        type: 'MOTHER',
        tagline: 'Primary Mother Hub',
        addressLine: 'NH-16',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: PIN,
        temperatureClasses: ['AMB'],
      }),
    ).id;
    const zone = data<{ id: string; isSecure: boolean }>(
      await call(app, 'POST', `/admin/warehouses/${W}/zones`, admin, {
        code: 'V',
        name: 'Vault',
        temperatureClass: 'AMB',
        isSecure: true,
      }),
    );
    expect(zone.isSecure).toBe(true);
    await call(app, 'POST', `/admin/warehouses/${W}/zones/${zone.id}/racks`, admin, {
      maxWeightKg: 9000,
      volumeM3: 30,
      generateBins: { count: 2, maxWeightKg: 3000, volumeM3: 10 },
    });
    bins = data<{ id: string }[]>(
      await call(app, 'GET', `/admin/warehouses/${W}/bins?limit=10`, admin),
    ).map((x) => x.id);
    const door = await call(app, 'POST', `/admin/warehouses/${W}/dock-doors`, admin, {
      code: 'HB-02',
      name: 'Heavy Bay 02',
      type: 'LOADING',
      vehicleClass: 'HEAVY_TRUCK',
      capacityPerDay: 40,
      capacityUnit: 'TONNES',
      equipment: 'WEIGHBRIDGE',
    });
    expect(door.statusCode, door.body).toBe(201);
    doorId = data<{ id: string; equipment: string }>(door).id;
    expect(data<{ equipment: string }>(door).equipment).toBe('WEIGHBRIDGE');
    const r = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      admin,
      {
        warehouseId: W,
        lines: [
          { variantId: A, batchNo: `D1-${TAG}`, expiryDate: '2027-08-01', qty: 50, binId: bins[0] },
        ],
      },
      { 'idempotency-key': randomUUID() },
    );
    for (const l of data<{ lines: { batchId: string }[] }>(r).lines)
      await call(app, 'POST', '/wms/stock/quality/release', admin, {
        warehouseId: W,
        batchId: l.batchId,
      });
  });

  afterAll(async () => {
    await app.diContainer
      .resolve('db')
      .wmsWarehouse.update({ where: { id: W }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('route master → fleet → trip → loading → weighbridge → depart (issue event) → pings → views → complete', async () => {
    const route = await call(app, 'POST', '/wms/dispatch/routes', admin, {
      warehouseId: W,
      code: `#8-${TAG}`,
      name: 'Route #8 – South Corridor',
      corridorName: 'NH-16 Express Corridor',
      pinCodes: [PIN],
      stops: [
        { name: 'Eluru hub', lat: 16.71, lng: 81.1 },
        { name: 'Bhimadole', lat: 16.8, lng: 81.26 },
        { name: 'Dwaraka Tirumala', lat: 16.95, lng: 81.25 },
      ],
    });
    expect(route.statusCode, route.body).toBe(201);
    const carrier = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/carriers', admin, {
        name: 'FarmX Fleet',
        type: 'OWN_FLEET',
      }),
    );
    const vehicle = await call(app, 'POST', '/wms/dispatch/vehicles', admin, {
      regNo: `AP39 TX ${TAG}`,
      carrierId: carrier.id,
      warehouseId: W,
      vehicleClass: 'HEAVY_TRUCK',
      capacityKg: 9000,
    });
    expect(vehicle.statusCode, vehicle.body).toBe(201);
    const v = data<{ id: string; regNo: string }>(vehicle);
    expect(v.regNo).toBe(`AP39TX${TAG}`);
    expect(
      (
        await call(app, 'POST', '/wms/dispatch/vehicles', admin, {
          regNo: `AP39TX${TAG}`,
          vehicleClass: 'TRUCK',
          capacityKg: 1000,
        })
      ).statusCode,
    ).toBe(409);
    const driver = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/drivers', admin, {
        name: 'Ramu',
        phone: '+919888877777',
        warehouseId: W,
        carrierId: carrier.id,
      }),
    );

    const s1 = await readyShipment(4);
    expect(s1.routeId).toBe(data<{ id: string }>(route).id);
    const trip = await call(app, 'POST', '/wms/dispatch/trips', admin, {
      warehouseId: W,
      shipmentIds: [s1.shipmentId],
      vehicleId: v.id,
      driverId: driver.id,
      dockDoorId: doorId,
      plannedDepartAt: new Date(Date.now() + 3_600_000).toISOString(),
      etaAt: new Date(Date.now() + 4 * 3_600_000).toISOString(),
    });
    expect(trip.statusCode, trip.body).toBe(201);
    const t = data<{ id: string; tripNo: string; status: string; plannedKg: number }>(trip);
    await legacyTrip(t.id);
    expect(t).toMatchObject({ status: 'PLANNED', plannedKg: 200 });
    const s2 = await readyShipment(2);
    const busy = await call(app, 'POST', '/wms/dispatch/trips', admin, {
      warehouseId: W,
      shipmentIds: [s2.shipmentId],
      vehicleId: v.id,
    });
    expect(errorOf(busy).details?.reason).toBe('VEHICLE_BUSY');

    const loading = await call(app, 'POST', `/wms/dispatch/trips/${t.id}/loading`, admin, {
      gateIn: true,
      loadedPct: 60,
      shipments: [{ shipmentId: s1.shipmentId, loadedKg: 200 }],
    });
    expect(data<{ status: string; loadedPct: number }>(loading)).toMatchObject({
      status: 'LOADING',
      loadedPct: 60,
    });
    const weigh = await call(app, 'POST', `/wms/dispatch/trips/${t.id}/weighbridge`, admin, {
      grossKg: 9203,
      tareKg: 9000,
      slipNo: 'WB-1',
    });
    expect(data<{ netKg: number; weightVerified: boolean; label: string }>(weigh)).toMatchObject({
      netKg: 203,
      weightVerified: true,
      label: 'Net: 0.20 T Verified',
    });

    const departed = await call(app, 'POST', `/wms/dispatch/trips/${t.id}/depart`, admin, {});
    expect(departed.statusCode, departed.body).toBe(200);
    expect(data<{ status: string }>(departed).status).toBe('DEPARTED');
    const shipment = await app.diContainer.resolve('fulfilmentRepository').shipment(s1.shipmentId);
    expect(shipment?.status).toBe('DISPATCHED');
    expect(shipment?.dispatchId).not.toBeNull();
    const ev = (await outbox(app, 'shipment.dispatched.v1', W)) as {
      dispatchId: string;
      shipmentId: string;
      lines: { variantId: string; qty: number }[];
    }[];
    expect(ev.find((e) => e.shipmentId === s1.shipmentId)).toMatchObject({
      dispatchId: shipment?.dispatchId,
      lines: [{ variantId: A, qty: 4 }],
    });
    const stockEv = (await outbox(app, 'warehouse.stock_changed.v1', W)) as { kind: string }[];
    expect(stockEv.filter((e) => e.kind === 'ISSUE')).toHaveLength(0); // inventory learns it from the dispatch event
    const sum = await app.diContainer.resolve('db').wmsStockSummary.findUnique({
      where: { warehouseId_variantId: { warehouseId: W, variantId: A } },
    });
    expect(sum).toMatchObject({ packed: 2, available: 44 });

    const p1 = await call(app, 'POST', `/wms/dispatch/trips/${t.id}/pings`, admin, {
      lat: 16.75,
      lng: 81.15,
      speedKmh: 42,
      remainingKm: 18,
      network: '4G',
    });
    expect(data<{ stored: boolean }>(p1).stored).toBe(true);
    const p2 = await call(app, 'POST', `/wms/dispatch/trips/${t.id}/pings`, admin, {
      lat: 16.76,
      lng: 81.16,
      speedKmh: 40,
    });
    expect(data<{ stored: boolean }>(p2).stored).toBe(false);
    const track = data<{
      speedKmh: number;
      nextMilestone: { name: string } | null;
      network: string;
    }>(await call(app, 'GET', `/wms/dispatch/trips/${t.id}/tracking`, admin));
    expect(track).toMatchObject({ speedKmh: 40, network: null });
    expect(track.nextMilestone?.name).toBe('Bhimadole');

    for (const path of [
      `/fulfilment/dispatched?warehouseId=${W}&page=1`,
      `/fulfilment/shipments/${s1.shipmentId}/dispatch-summary`,
      `/fulfilment/shipments/${s1.shipmentId}/vehicle`,
      `/fulfilment/shipments/${s1.shipmentId}/tracking`,
      `/fulfilment/shipments/${s1.shipmentId}/dispatch-info`,
      `/dispatch/trips/${t.id}`,
      `/dispatch/trips/${t.id}/route`,
      `/dispatch/trips/${t.id}/weighbridge`,
      `/dispatch/trips?warehouseId=${W}&page=1`,
      `/dispatch/weighbridge/recent?warehouseId=${W}`,
      `/dispatch/routes?warehouseId=${W}`,
      '/dispatch/carriers',
      `/dispatch/vehicles?warehouseId=${W}&available=1`,
      `/dispatch/drivers?warehouseId=${W}`,
      `/bulk/kpis?warehouseId=${W}`,
      `/bulk/orders?warehouseId=${W}&tab=all&page=1`,
      `/bulk/bays?warehouseId=${W}`,
      `/bulk/corridors?warehouseId=${W}`,
    ]) {
      const r1 = await call(app, 'GET', `/wms${path}`, admin);
      expect(r1.statusCode, `${path} ${r1.body}`).toBe(200);
      const r2 = await call(app, 'GET', `/admin/wms${path}`, admin);
      expect(r2.statusCode, `admin ${path} ${r2.body}`).toBe(200);
    }
    // D-78 C44
    const carriers = data<{ onTimePct: number | null; capacityKg: number; rating: unknown }[]>(
      await call(app, 'GET', '/wms/dispatch/carriers', admin),
    );
    expect(carriers.every((x) => typeof x.capacityKg === 'number' && x.rating === null)).toBe(true);
    expect(
      data<{ onTimePct: number | null }[]>(
        await call(app, 'GET', '/wms/dispatch/carriers?minOnTimePct=100', admin),
      ).every((x) => x.onTimePct === 100),
    ).toBe(true);
    expect(
      (await call(app, 'GET', '/wms/dispatch/carriers?minOnTimePct=101', admin)).statusCode,
    ).toBe(422);
    const vans = data<{ vehicleClass: string; documents: unknown }[]>(
      await call(
        app,
        'GET',
        `/wms/dispatch/vehicles?warehouseId=${W}&vehicleClass=MINI_TRUCK`,
        admin,
      ),
    );
    expect(vans.every((v) => v.vehicleClass === 'MINI_TRUCK')).toBe(true);
    const summary = data<{ bay: string; transit: { status: string } }>(
      await call(app, 'GET', `/wms/fulfilment/shipments/${s1.shipmentId}/dispatch-summary`, admin),
    );
    expect(summary).toMatchObject({ bay: 'HB-02', transit: { status: 'DEPARTED' } });
    const bays = data<{ bays: { code: string; heavy: boolean; equipment: string }[] }>(
      await call(app, 'GET', `/wms/bulk/bays?warehouseId=${W}`, admin),
    );
    expect(bays.bays.find((x) => x.code === 'HB-02')).toMatchObject({
      heavy: true,
      equipment: 'WEIGHBRIDGE',
    });
    const csv = await call(app, 'GET', `/wms/bulk/orders/export.csv?warehouseId=${W}`, admin);
    expect(csv.headers['content-type']).toContain('text/csv');

    // W18.09: the shipment is still out (pending) → closing needs a note.
    const unexplained = await call(app, 'POST', `/wms/dispatch/trips/${t.id}/complete`, admin);
    expect(unexplained.statusCode, unexplained.body).toBe(422);
    expect(errorOf(unexplained).details).toMatchObject({
      reason: 'CLOSURE_NOTE_REQUIRED',
      shipments: { loaded: 1, delivered: 0, pending: 1, difference: 1 },
    });
    const done = await call(app, 'POST', `/wms/dispatch/trips/${t.id}/complete`, admin, {
      closureNote: 'Shipment still with the 3PL; POD expected tomorrow',
    });
    expect(data<{ status: string }>(done).status).toBe('COMPLETED');
    const cancelLate = await call(app, 'POST', `/wms/dispatch/trips/${t.id}/cancel`, admin, {
      reason: 'Too late to cancel',
    });
    expect(cancelLate.statusCode).toBe(409);

    await deliver(app, 'inventory.issue_rejected.v1', {
      dispatchId: randomUUID(),
      shipmentId: s1.shipmentId,
      orderRef: s1.orderId,
      warehouseId: W,
      lines: [{ variantId: A, requested: 4, held: 0 }],
    });
    const ex = data<{ type: string; shipmentId: string }[]>(
      await call(app, 'GET', `/wms/fulfilment/exceptions?warehouseId=${W}`, admin),
    );
    expect(ex.some((e) => e.type === 'ISSUE_MISMATCH' && e.shipmentId === s1.shipmentId)).toBe(
      true,
    );

    const parts = await app.diContainer.resolve('dispatchRepository').maintainPingPartitions();
    expect(parts.dropped).toEqual([]);
    expect(
      await app.diContainer.resolve('dispatchRepository').downsamplePings(),
    ).toBeGreaterThanOrEqual(0);
  });

  it('D-61 gate-out saga: invoice first; blocked / unavailable leave the trip untouched; stale + missing refused; print is scoped', async () => {
    const carrier = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/carriers', admin, {
        name: 'Invoice Fleet',
        type: 'OWN_FLEET',
      }),
    );
    const v = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/vehicles', admin, {
        regNo: `AP39 IV ${TAG}`,
        carrierId: carrier.id,
        warehouseId: W,
        vehicleClass: 'TRUCK',
        capacityKg: 5000,
      }),
    );
    const driver = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/drivers', admin, {
        name: 'Invoice Driver',
        phone: `+9198${String(Math.floor(Math.random() * 90_000_000) + 10_000_000)}`,
        warehouseId: W,
        carrierId: carrier.id,
      }),
    );
    const s1 = await readyShipment(3);
    const trip = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/trips', admin, {
        warehouseId: W,
        shipmentIds: [s1.shipmentId],
        vehicleId: v.id,
        driverId: driver.id,
      }),
    );
    await legacyTrip(trip.id);
    const shipmentStatus = async () =>
      (await app.diContainer.resolve('fulfilmentRepository').shipment(s1.shipmentId))?.status;

    // 1. order-service refuses → 409 INVOICE_BLOCKED, nothing moved.
    orderService.invoiceAnswer = {
      ok: false,
      conflict: {
        message: 'Invoice cannot be issued',
        details: {
          reason: 'INVOICE_INVALID',
          issues: [{ path: 'seller', message: 'missing GSTIN' }],
        },
      },
    };
    const depart = () => call(app, 'POST', `/wms/dispatch/trips/${trip.id}/depart`, admin, {});
    const blocked = await depart();
    expect(blocked.statusCode).toBe(409);
    expect(errorOf(blocked).details?.reason).toBe('INVOICE_BLOCKED');
    expect(await shipmentStatus()).toBe('READY_TO_DISPATCH');

    // 2. order-service down → 503, nothing moved.
    orderService.invoiceAnswer = 'UNAVAILABLE';
    const down = await depart();
    expect(down.statusCode).toBe(503);
    expect(await shipmentStatus()).toBe('READY_TO_DISPATCH');

    // 3. D-84: above the e-way limit nothing leaves without a valid e-way bill, on an old trip too.
    orderService.invoiceAnswer = null;
    orderService.invoicePaise = 6_000_000;
    const noEway = await depart();
    expect([noEway.statusCode, errorOf(noEway).details?.reason]).toEqual([
      409,
      'EWAY_BILL_MISSING',
    ]);
    expect(await shipmentStatus()).toBe('READY_TO_DISPATCH');
    const eway = await call(
      app,
      'POST',
      `/wms/fulfilment/shipments/${s1.shipmentId}/documents`,
      admin,
      {
        docType: 'EWAY_BILL',
        refNo: '12345678901234',
        validUntil: new Date(Date.now() + 86_400_000).toISOString(),
      },
      { 'idempotency-key': randomUUID() },
    );
    expect(eway.statusCode, eway.body).toBe(201);
    // Issued → departs; the invoice billed exactly the packed lines (shared hash vector).
    const ok = await depart();
    orderService.invoicePaise = 4_000_000;
    expect(ok.statusCode, ok.body).toBe(200);
    const out = data<{
      status: string;
      invoices: { invoiceNo: string; ewayBillRequired: boolean }[];
    }>(ok);
    expect(out.status).toBe('DEPARTED');
    expect(out.invoices[0]?.invoiceNo).toMatch(/^FX\/2627\//);
    expect(out.invoices[0]?.ewayBillRequired).toBe(true);
    const sent = orderService.invoiceCalls.filter((c) => c.shipmentId === s1.shipmentId).at(-1);
    expect(sent?.lines).toEqual([{ lineNo: 1, qty: 3 }]);
    expect(sent?.linesHash).toBe(invoiceLinesHash([{ lineNo: 1, qty: 3 }]));
    // D-80 P7: the invoice is issued by the warehouse the goods leave from.
    expect(sent?.shipFrom.stateCode).toMatch(/^\d{2}$/);
    expect(sent?.shipFrom.address).toMatch(/\d{6}$/);
    expect(await shipmentStatus()).toBe('DISPATCHED');

    // 4. Under the row lock: a stale hash or a missing invoice never dispatches.
    const s2 = await readyShipment(2);
    const floor = app.diContainer.resolve('fulfilmentFloor');
    const tx = app.diContainer.resolve('runInTransaction');
    const actor = { type: 'SYSTEM' as const, id: null };
    await expect(
      tx((t) =>
        floor.dispatchInTx(t, s2.shipmentId, actor, null, {
          shipmentId: s2.shipmentId,
          shipmentNo: 'X',
          linesHash: invoiceLinesHash([{ lineNo: 1, qty: 1 }]),
          invoice: null,
          ewayBillRequired: false,
        }),
      ),
    ).rejects.toMatchObject({ details: { reason: 'INVOICE_STALE' } });
    await expect(
      tx((t) => floor.dispatchInTx(t, s2.shipmentId, actor, null)),
    ).rejects.toMatchObject({
      details: { reason: 'INVOICE_MISSING' },
    });

    // 5. Print: own warehouse → PDF; another warehouse's staff → 404 (no enumeration).
    const print = (shipmentId: string, user: string) =>
      call(app, 'GET', `/wms/fulfilment/shipments/${shipmentId}/invoice.pdf`, user);
    const pdf = await print(s1.shipmentId, admin);
    expect(pdf.statusCode, pdf.body).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    const outsider = staff([], { [randomUUID()]: ['fulfilment.view'] });
    const hidden = await print(s1.shipmentId, outsider);
    expect(hidden.statusCode).toBe(404);
    const before = await print(s2.shipmentId, admin);
    expect(before.statusCode).toBe(404);
    expect(errorOf(before).details?.reason).toBe('NO_INVOICE');
    const audits = await app.diContainer.resolve('db').wmsAuditLog.findMany({
      where: { targetId: s1.shipmentId, action: 'fulfilment.invoice_printed' },
    });
    expect(audits).toHaveLength(1);
  });

  it('D-61 flag off (dev / test only): an unreachable invoice service is logged and the shipment goes', async () => {
    const s = await readyShipment(1);
    const c = app.diContainer.cradle;
    const floor = new FulfilmentFloor({
      ...c,
      config: { ...c.config, DISPATCH_REQUIRE_INVOICE: false },
      orderClient: { issueShipmentInvoice: () => Promise.reject(new Error('down')) } as never,
    });
    const gate = await floor.prepareInvoices([s.shipmentId], null);
    expect(gate.get(s.shipmentId)).toMatchObject({ linesHash: null, invoice: null });
  });

  it('D-67: home-warehouse guard, app-driver eligibility (highest version wins), one login per driver, one active trip per pool driver (x10)', async () => {
    const r = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      admin,
      {
        warehouseId: W,
        lines: [
          {
            variantId: A,
            batchNo: `D67-${TAG}`,
            expiryDate: '2027-08-01',
            qty: 20,
            binId: bins[1],
          },
        ],
      },
      { 'idempotency-key': randomUUID() },
    );
    for (const l of data<{ lines: { batchId: string }[] }>(r).lines)
      await call(app, 'POST', '/wms/stock/quality/release', admin, {
        warehouseId: W,
        batchId: l.batchId,
      });
    const phone = () => `+9197${String(Math.floor(Math.random() * 90_000_000) + 10_000_000)}`;
    const driver = async (body: Record<string, unknown>) => {
      const res = await call(app, 'POST', '/wms/dispatch/drivers', admin, {
        name: 'IT D67',
        phone: phone(),
        ...body,
      });
      expect(res.statusCode, res.body).toBe(201);
      return data<{ id: string; appUserId: string | null; eligible: boolean }>(res);
    };
    const pool = await driver({ warehouseId: null, driverType: 'THREE_PL' });
    const elsewhere = await driver({ warehouseId: randomUUID() });
    const appPhone = phone();
    const appDriver = await driver({
      phone: appPhone,
      warehouseId: W,
      appAccess: true,
      driverType: 'PARTNER',
    });
    expect(appDriver.appUserId).toBe(appLogins.get(appPhone));
    const dup = await call(app, 'POST', '/wms/dispatch/drivers', admin, {
      name: 'Same phone',
      phone: appPhone,
      warehouseId: W,
      appAccess: true,
    });
    expect(dup.statusCode).toBe(409);
    expect(errorOf(dup).details?.reason).toBe('APP_ACCOUNT_IN_USE');
    const snapshot = (await outbox(app, 'dispatch.driver_changed.v1', W)).find(
      (e) => e.driverId === appDriver.id,
    );
    expect(snapshot).toMatchObject({
      userId: appDriver.appUserId,
      driverType: 'PARTNER',
      status: 'ACTIVE',
    });

    const ships = [];
    for (let i = 0; i < 11; i += 1) ships.push((await readyShipment(1)).shipmentId);
    const trip = (shipmentId: string, driverId: string) =>
      call(app, 'POST', '/wms/dispatch/trips', admin, {
        warehouseId: W,
        shipmentIds: [shipmentId],
        driverId,
      });

    const other = await trip(ships[0] ?? '', elsewhere.id);
    expect(other.statusCode).toBe(422);
    expect(errorOf(other).details?.reason).toBe('DRIVER_OTHER_WAREHOUSE');
    const ineligible = await trip(ships[0] ?? '', appDriver.id);
    expect(ineligible.statusCode).toBe(422);
    expect(errorOf(ineligible).details?.reason).toBe('DRIVER_INELIGIBLE');
    const eligibility = (eligible: boolean, version: number) =>
      deliver(app, 'logistics.eligibility_changed.v1', {
        subjectType: 'DRIVER',
        subjectId: appDriver.id,
        eligible,
        coldEligible: false,
        reasons: eligible ? [] : ['DRIVING_LICENCE_MISSING'],
        validUntil: null,
        version,
      });
    await eligibility(true, 2);
    await eligibility(false, 1); // late, older: ignored
    expect((await trip(ships[0] ?? '', appDriver.id)).statusCode).toBe(201);

    const results = await Promise.all(ships.slice(1).map((s) => trip(s, pool.id)));
    expect(results.filter((x) => x.statusCode === 201)).toHaveLength(1);
    const refused = results.filter((x) => x.statusCode !== 201);
    expect(refused).toHaveLength(9);
    for (const x of refused) expect(errorOf(x).details?.reason, x.body).toBe('DRIVER_BUSY');

    const sync = await app.inject({
      method: 'GET',
      url: '/internal/wms/driver/sync/drivers?limit=500',
      headers: { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN },
    });
    expect(sync.statusCode).toBe(200);
    let after: string | null = data<{ nextAfter: string | null }>(sync).nextAfter;
    const seen = data<{ items: { driverId: string; userId: string | null }[] }>(sync).items;
    while (after !== null) {
      const page = await app.inject({
        method: 'GET',
        url: `/internal/wms/driver/sync/drivers?limit=500&after=${after}`,
        headers: { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN },
      });
      seen.push(...data<{ items: { driverId: string; userId: string | null }[] }>(page).items);
      after = data<{ nextAfter: string | null }>(page).nextAfter;
    }
    expect(seen.find((d) => d.driverId === appDriver.id)?.userId).toBe(appDriver.appUserId);
    const names = await app.inject({
      method: 'GET',
      url: `/internal/wms/driver/drivers?ids=${appDriver.id}`,
      headers: { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN },
    });
    expect(data<{ driverId: string; name: string; phone: string }[]>(names)).toEqual([
      expect.objectContaining({ driverId: appDriver.id, name: 'IT D67', phone: appPhone }),
    ]);
    expect(
      (await app.inject({ method: 'GET', url: '/internal/wms/driver/sync/drivers' })).statusCode,
    ).toBe(401);
  });

  it('D-67 Phase 2: driver internal routes — manifest, deliveries, summary, scan, pings (attribution, order), completion, trip response', async () => {
    const r = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      admin,
      {
        warehouseId: W,
        lines: [
          {
            variantId: A,
            batchNo: `D67B-${TAG}`,
            expiryDate: '2027-08-01',
            qty: 10,
            binId: bins[1],
          },
        ],
      },
      { 'idempotency-key': randomUUID() },
    );
    for (const l of data<{ lines: { batchId: string }[] }>(r).lines)
      await call(app, 'POST', '/wms/stock/quality/release', admin, {
        warehouseId: W,
        batchId: l.batchId,
      });
    const db = app.diContainer.resolve('db');
    const phone = () => `+9196${String(Math.floor(Math.random() * 90_000_000) + 10_000_000)}`;
    const appDriver = async () => {
      const d = data<{ id: string }>(
        await call(app, 'POST', '/wms/dispatch/drivers', admin, {
          name: 'IT Route Driver',
          phone: phone(),
          warehouseId: W,
          appAccess: true,
        }),
      );
      await deliver(app, 'logistics.eligibility_changed.v1', {
        subjectType: 'DRIVER',
        subjectId: d.id,
        eligible: true,
        coldEligible: true,
        reasons: [],
        validUntil: null,
        version: 1,
      });
      return d.id;
    };
    const me = await appDriver();
    const other = await appDriver();
    const internal = (method: 'GET' | 'POST', url: string, payload?: object) =>
      app.inject({
        method,
        url: `/internal/wms/driver${url}`,
        headers: { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN },
        ...(payload === undefined ? {} : { payload }),
      });
    const s1 = await readyShipment(1);
    const s2 = await readyShipment(1);
    const created = await call(app, 'POST', '/wms/dispatch/trips', admin, {
      warehouseId: W,
      shipmentIds: [s1.shipmentId, s2.shipmentId],
      driverId: me,
    });
    expect(created.statusCode, created.body).toBe(201);
    const trip = data<{ id: string; tripNo: string }>(created);

    const m = await internal('GET', `/trips/${trip.id}/manifest?driverId=${me}`);
    expect(m.statusCode, m.body).toBe(200);
    const manifest = data<{
      status: string;
      stops: {
        seq: number;
        shipmentId: string;
        boxes: number;
        attemptNo: number;
        address: { village: string };
      }[];
    }>(m);
    expect(manifest.status).toBe('PLANNED');
    // Stop order is the trip's seq (not necessarily creation order).
    expect(manifest.stops.map((x) => x.seq)).toEqual([1, 2]);
    expect(new Set(manifest.stops.map((x) => x.shipmentId))).toEqual(
      new Set([s1.shipmentId, s2.shipmentId]),
    );
    expect(manifest.stops.every((x) => x.boxes === 1 && x.attemptNo === 1)).toBe(true);
    expect(manifest.stops[0]?.address.village).toBe('Bhimadole');
    expect((await internal('GET', `/trips/${trip.id}/manifest?driverId=${other}`)).statusCode).toBe(
      404,
    );

    const day = `from=${new Date(Date.now() - 86_400_000).toISOString()}&to=${new Date(Date.now() + 86_400_000).toISOString()}`;
    expect(data(await internal('GET', `/summary?driverId=${me}&${day}`))).toMatchObject({
      toPickUp: 2,
      inTransit: 0,
    });
    const page1 = data<{ items: { shipmentId: string; tab: string }[]; nextCursor: string | null }>(
      await internal('GET', `/deliveries?driverId=${me}&tab=PENDING&limit=1`),
    );
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]?.tab).toBe('PENDING');
    const page2 = data<{ items: { shipmentId: string }[]; nextCursor: string | null }>(
      await internal(
        'GET',
        `/deliveries?driverId=${me}&tab=PENDING&limit=1&cursor=${page1.nextCursor ?? ''}`,
      ),
    );
    expect(new Set([page1.items[0]?.shipmentId, page2.items[0]?.shipmentId])).toEqual(
      new Set([s1.shipmentId, s2.shipmentId]),
    );
    const shipmentNo = data<{ shipmentNo: string }>(
      await internal('GET', `/deliveries/${s1.shipmentId}?driverId=${me}`),
    ).shipmentNo;
    expect(
      data<{ items: unknown[] }>(
        await internal('GET', `/deliveries?driverId=${me}&q=${shipmentNo}`),
      ).items,
    ).toHaveLength(1);
    expect(
      (await internal('GET', `/deliveries/${s1.shipmentId}?driverId=${other}`)).statusCode,
    ).toBe(404);

    expect(
      data(await internal('GET', `/scan?driverId=${me}&code=${shipmentNo.toLowerCase()}`)),
    ).toMatchObject({
      type: 'SHIPMENT',
      onMyTrip: true,
      nextAction: 'OPEN_STOP',
    });
    expect(data(await internal('GET', `/scan?driverId=${other}&code=${shipmentNo}`))).toMatchObject(
      {
        onMyTrip: false,
        nextAction: 'NOT_ON_MY_TRIP',
      },
    );
    expect(data(await internal('GET', `/scan?driverId=${me}&code=${trip.tripNo}`))).toMatchObject({
      type: 'TRIP',
      nextAction: 'OPEN_TRIP',
    });
    const unknown = await internal('GET', `/scan?driverId=${me}&code=NOPE-${TAG}`);
    expect(unknown.statusCode).toBe(404);
    expect(errorOf(unknown).details?.reason).toBe('UNKNOWN_CODE');

    // Departure (state only; the gate-out saga is covered above).
    const departedAt = new Date(Date.now() - 10 * 60_000);
    await db.wmsTrip.update({ where: { id: trip.id }, data: { status: 'DEPARTED', departedAt } });
    await db.wmsShipment.updateMany({
      where: { id: { in: [s1.shipmentId, s2.shipmentId] } },
      data: { status: 'DISPATCHED' },
    });
    const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
    const pings = await internal('POST', '/pings', {
      driverId: me,
      points: [
        { lat: 16.7, lng: 81.1, at: at(20) }, // before departure: not this trip
        { lat: 16.71, lng: 81.11, at: at(5) },
        { lat: 16.73, lng: 81.13, at: at(1) },
        { lat: 16.72, lng: 81.12, at: at(3) },
      ],
    });
    expect(data(pings)).toMatchObject({
      stored: 3,
      attributed: 3,
      dropped: 1,
      completedTripIds: [],
    });
    const late = await internal('POST', '/pings', {
      driverId: me,
      points: [{ lat: 16.0, lng: 81.0, at: at(4) }],
    });
    expect(data(late)).toMatchObject({ stored: 1 });
    const t1 = await db.wmsTrip.findUnique({ where: { id: trip.id } });
    expect(t1?.lastLat?.toString()).toBe('16.73');
    expect(await db.wmsTripPing.count({ where: { tripId: trip.id } })).toBe(4);
    expect(data(await internal('GET', `/summary?driverId=${me}&${day}`))).toMatchObject({
      inTransit: 2,
    });

    const open = await internal('POST', `/trips/${trip.id}/complete`, {
      driverId: me,
      reason: 'BACK_AT_DEPOT',
    });
    expect(open.statusCode).toBe(409);
    expect(errorOf(open).details?.reason).toBe('OPEN_STOPS');
    await db.wmsShipment.update({
      where: { id: s1.shipmentId },
      data: { status: 'DELIVERED', deliveredAt: new Date() },
    });
    await db.wmsShipment.update({
      where: { id: s2.shipmentId },
      data: { status: 'DELIVERY_FAILED' },
    });
    const done = await internal('POST', `/trips/${trip.id}/complete`, {
      driverId: me,
      reason: 'BACK_AT_DEPOT',
    });
    expect(data(done)).toMatchObject({ status: 'COMPLETED' });
    expect(
      data(
        await internal('POST', `/trips/${trip.id}/complete`, {
          driverId: me,
          reason: 'BACK_AT_DEPOT',
        }),
      ),
    ).toMatchObject({ status: 'COMPLETED' });
    const statusEvents = (await outbox(app, 'dispatch.trip_changed.v1', W)).filter(
      (e) => e.tripId === trip.id,
    );
    expect(statusEvents.at(-1)).toMatchObject({ status: 'COMPLETED', changes: ['STATUS'] });

    // GPS back at the node completes a departed trip whose stops are done.
    await db.wmsWarehouse.update({
      where: { id: W },
      data: { latitude: '16.710000', longitude: '81.100000' },
    });
    const s3 = await readyShipment(1);
    const trip2 = data<{ id: string; assignmentVersion?: number }>(
      await call(app, 'POST', '/wms/dispatch/trips', admin, {
        warehouseId: W,
        shipmentIds: [s3.shipmentId],
        driverId: me,
      }),
    );
    // A response for this assignment is stored; a stale one is ignored.
    const t2row = await db.wmsTrip.findUnique({ where: { id: trip2.id } });
    const respond = (version: number, response: string) =>
      deliver(app, 'logistics.trip_response.v1', {
        tripId: trip2.id,
        driverId: me,
        assignmentVersion: version,
        response,
        reason: null,
        at: new Date().toISOString(),
      });
    await respond(t2row?.assignmentVersion ?? 0, 'ACCEPTED');
    await respond((t2row?.assignmentVersion ?? 0) + 7, 'DECLINED');
    expect((await db.wmsTrip.findUnique({ where: { id: trip2.id } }))?.driverResponse).toBe(
      'ACCEPTED',
    );
    await db.wmsTrip.update({
      where: { id: trip2.id },
      data: { status: 'DEPARTED', departedAt: new Date(Date.now() - 60_000) },
    });
    await db.wmsShipment.update({
      where: { id: s3.shipmentId },
      data: { status: 'DELIVERED', deliveredAt: new Date() },
    });
    const home = await internal('POST', '/pings', {
      driverId: me,
      points: [{ lat: 16.7105, lng: 81.1004, at: new Date().toISOString() }],
    });
    expect(data(home)).toMatchObject({ completedTripIds: [trip2.id] });
    expect((await db.wmsTrip.findUnique({ where: { id: trip2.id } }))?.status).toBe('COMPLETED');
  });

  it('D-67 Phase 3: assets at packing (calibration) → custody ACCEPTED issues them once → reassign puts them back; departure needs custody', async () => {
    const r = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      admin,
      {
        warehouseId: W,
        lines: [
          {
            variantId: A,
            batchNo: `D67C-${TAG}`,
            expiryDate: '2027-08-01',
            qty: 5,
            binId: bins[1],
          },
        ],
      },
      { 'idempotency-key': randomUUID() },
    );
    for (const l of data<{ lines: { batchId: string }[] }>(r).lines)
      await call(app, 'POST', '/wms/stock/quality/release', admin, {
        warehouseId: W,
        batchId: l.batchId,
      });
    const db = app.diContainer.resolve('db');
    const key = randomUUID().slice(0, 6).toUpperCase();
    const shipper = `SH-${key}`;
    const logger = `LG-${key}`;
    expect(
      (
        await call(app, 'POST', '/wms/assets', admin, {
          warehouseId: W,
          kind: 'SHIPPER',
          tags: [shipper],
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await call(app, 'POST', '/wms/assets', admin, {
          warehouseId: W,
          kind: 'LOGGER',
          tags: [logger],
        })
      ).statusCode,
    ).toBe(201);
    const dup = await call(app, 'POST', '/wms/assets', admin, {
      warehouseId: W,
      kind: 'SHIPPER',
      tags: [shipper],
    });
    expect(errorOf(dup).details?.reason).toBe('TAG_TAKEN');
    const assets = data<{ id: string; tag: string }[]>(
      await call(app, 'GET', `/wms/assets?warehouseId=${W}&q=${key}`, admin),
    );
    const loggerId = assets.find((a) => a.tag === logger)?.id ?? '';

    const p = await toPacking(1);
    const box = [{ packageType: 'BOX', shipperTag: shipper, loggerSerial: logger, sealNo: 'S-1' }];
    const uncalibrated = await call(
      app,
      'POST',
      `/wms/fulfilment/shipments/${p.shipmentId}/pack`,
      admin,
      { packages: box },
    );
    expect(errorOf(uncalibrated).details?.reason).toBe('LOGGER_CALIBRATION_EXPIRED');
    const yearAhead = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
    const cal = await call(app, 'POST', `/wms/assets/${loggerId}/calibrations`, admin, {
      calibratedAt: new Date().toISOString().slice(0, 10),
      validUntil: yearAhead,
      certificateNo: 'CAL-1',
    });
    expect(cal.statusCode, cal.body).toBe(201);
    await finish(p.shipmentId, box);
    const packedRows = await db.wmsAsset.findMany({ where: { tag: { in: [shipper, logger] } } });
    expect(packedRows.map((a) => [a.status, a.currentShipmentId])).toEqual([
      ['PACKED', p.shipmentId],
      ['PACKED', p.shipmentId],
    ]);

    const appDriver = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/drivers', admin, {
        name: 'IT Custody Driver',
        phone: `+9195${String(Math.floor(Math.random() * 90_000_000) + 10_000_000)}`,
        warehouseId: W,
        appAccess: true,
      }),
    ).id;
    await deliver(app, 'logistics.eligibility_changed.v1', {
      subjectType: 'DRIVER',
      subjectId: appDriver,
      eligible: true,
      coldEligible: true,
      reasons: [],
      validUntil: null,
      version: 1,
    });
    const vehicle = async (suffix: string) =>
      data<{ id: string }>(
        await call(app, 'POST', '/wms/dispatch/vehicles', admin, {
          regNo: `AP37C${suffix}${TAG}`.slice(0, 20),
          warehouseId: W,
          vehicleClass: 'TRUCK',
          capacityKg: 5000,
        }),
      ).id;
    const v1 = await vehicle('A');
    const v2 = await vehicle('B');
    for (const v of [v1, v2])
      await deliver(app, 'logistics.eligibility_changed.v1', {
        subjectType: 'VEHICLE',
        subjectId: v,
        eligible: true,
        coldEligible: true,
        reasons: [],
        validUntil: null,
        version: 1,
      });
    const created = await call(app, 'POST', '/wms/dispatch/trips', admin, {
      warehouseId: W,
      shipmentIds: [p.shipmentId],
      driverId: appDriver,
      vehicleId: v1,
    });
    expect(created.statusCode, created.body).toBe(201);
    const trip = data<{ id: string }>(created);
    await legacyTrip(trip.id);
    const noCustody = await call(app, 'POST', `/wms/dispatch/trips/${trip.id}/depart`, admin, {});
    expect(errorOf(noCustody).details?.reason).toBe('CUSTODY_NOT_ACCEPTED');

    const custody = (custodyId: string, vehicleId: string, assignmentVersion: number) =>
      deliver(app, 'logistics.custody_changed.v1', {
        custodyId,
        tripId: trip.id,
        kind: 'PICKUP',
        stopRef: W,
        status: 'ACCEPTED',
        driverId: appDriver,
        vehicleId,
        assignmentVersion,
        packageIds: [],
        at: new Date().toISOString(),
      });
    const t0 = await db.wmsTrip.findUniqueOrThrow({ where: { id: trip.id } });
    const c1 = randomUUID();
    await custody(c1, v1, t0.assignmentVersion);
    await custody(c1, v1, t0.assignmentVersion); // replay
    const issued = await db.wmsAsset.findMany({ where: { tag: { in: [shipper, logger] } } });
    expect(
      issued.every(
        (a) => a.status === 'ISSUED' && a.currentTripId === trip.id && a.currentCustodyId === c1,
      ),
    ).toBe(true);
    const issueMoves = await db.wmsAssetMovement.count({ where: { custodyId: c1, kind: 'ISSUE' } });
    expect(issueMoves).toBe(2);
    expect((await db.wmsTrip.findUniqueOrThrow({ where: { id: trip.id } })).custodyStatus).toBe(
      'ACCEPTED',
    );

    // Reassign the vehicle before departure: custody resets, assets back to PACKED.
    const re = await call(app, 'POST', `/wms/dispatch/trips/${trip.id}/reassign`, admin, {
      vehicleId: v2,
      reason: 'Vehicle A has a flat tyre',
    });
    expect(re.statusCode, re.body).toBe(200);
    const t1 = await db.wmsTrip.findUniqueOrThrow({ where: { id: trip.id } });
    expect(t1).toMatchObject({
      custodyStatus: 'NONE',
      custodyId: null,
      assignmentVersion: t0.assignmentVersion + 1,
    });
    expect(
      (await db.wmsAsset.findMany({ where: { tag: { in: [shipper, logger] } } })).every(
        (a) => a.status === 'PACKED',
      ),
    ).toBe(true);
    // A late event for the old assignment is ignored.
    await custody(randomUUID(), v1, t0.assignmentVersion);
    expect((await db.wmsTrip.findUniqueOrThrow({ where: { id: trip.id } })).custodyStatus).toBe(
      'NONE',
    );
    // The new pickup issues them again (new custody), then the trip may leave.
    const c2 = randomUUID();
    await custody(c2, v2, t1.assignmentVersion);
    expect(await db.wmsAssetMovement.count({ where: { custodyId: c2, kind: 'ISSUE' } })).toBe(2);
    const departed = await call(app, 'POST', `/wms/dispatch/trips/${trip.id}/depart`, admin, {});
    expect(departed.statusCode, departed.body).toBe(200);
  });

  it('D-67 Phase 4: app-driver stops — start (code once), verify-only, resend refused after verify, deliver idempotent on sourceRef, fail per attempt, LOG override', async () => {
    const r = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      admin,
      {
        warehouseId: W,
        lines: [
          {
            variantId: A,
            batchNo: `D67D-${TAG}`,
            expiryDate: '2027-08-01',
            qty: 6,
            binId: bins[1],
          },
        ],
      },
      { 'idempotency-key': randomUUID() },
    );
    for (const l of data<{ lines: { batchId: string }[] }>(r).lines)
      await call(app, 'POST', '/wms/stock/quality/release', admin, {
        warehouseId: W,
        batchId: l.batchId,
      });
    const db = app.diContainer.resolve('db');
    const eligible = (subjectType: 'DRIVER' | 'VEHICLE', subjectId: string) =>
      deliver(app, 'logistics.eligibility_changed.v1', {
        subjectType,
        subjectId,
        eligible: true,
        coldEligible: true,
        reasons: [],
        validUntil: null,
        version: 1,
      });
    const me = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/drivers', admin, {
        name: 'IT Stop Driver',
        phone: `+9194${String(Math.floor(Math.random() * 90_000_000) + 10_000_000)}`,
        warehouseId: W,
        appAccess: true,
      }),
    ).id;
    await eligible('DRIVER', me);
    const v = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/vehicles', admin, {
        regNo: `AP37D${TAG}`,
        warehouseId: W,
        vehicleClass: 'TRUCK',
        capacityKg: 5000,
      }),
    ).id;
    await eligible('VEHICLE', v);
    const buyer = customer();
    const ships = [];
    for (let i = 0; i < 3; i += 1) {
      const p = await toPacking(1, buyer);
      await finish(p.shipmentId, [{ packageType: 'BOX', count: 1 }]);
      ships.push(p);
    }
    const created = await call(app, 'POST', '/wms/dispatch/trips', admin, {
      warehouseId: W,
      shipmentIds: ships.map((x) => x.shipmentId),
      driverId: me,
      vehicleId: v,
    });
    expect(created.statusCode, created.body).toBe(201);
    const trip = data<{ id: string }>(created);
    await legacyTrip(trip.id);
    const t0 = await db.wmsTrip.findUniqueOrThrow({ where: { id: trip.id } });
    await deliver(app, 'logistics.custody_changed.v1', {
      custodyId: randomUUID(),
      tripId: trip.id,
      kind: 'PICKUP',
      stopRef: W,
      status: 'ACCEPTED',
      driverId: me,
      vehicleId: v,
      assignmentVersion: t0.assignmentVersion,
      packageIds: [],
      at: new Date().toISOString(),
    });
    const dep = await call(app, 'POST', `/wms/dispatch/trips/${trip.id}/depart`, admin, {});
    expect(dep.statusCode, dep.body).toBe(200);

    const internal = (method: 'GET' | 'POST', url: string, payload?: object) =>
      app.inject({
        method,
        url: `/internal/wms/driver${url}`,
        headers: { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN },
        ...(payload === undefined ? {} : { payload }),
      });
    const [s1, s2, s3] = ships.map((x) => x.shipmentId);
    const codeOf = async (orderId: string) =>
      data<{ deliveryOtp: string | null }[]>(
        await call(app, 'GET', `/shipments?orderId=${orderId}`, buyer),
      )[0]?.deliveryOtp ?? '';

    const before = data<{
      status: string;
      receiver: { phone: string | null };
      lines: { lots: { batchNo: string | null }[] }[];
      otp: unknown;
    }>(await internal('GET', `/stops/${s1}?driverId=${me}`));
    expect(before).toMatchObject({ status: 'DISPATCHED', otp: null, receiver: { phone: null } });
    expect(before.lines[0]?.lots[0]?.batchNo).toBeTruthy();
    const other = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/drivers', admin, {
        name: 'Other',
        phone: '+919400000001',
        warehouseId: W,
      }),
    ).id;
    expect((await internal('GET', `/stops/${s1}?driverId=${other}`)).statusCode).toBe(404);

    const started = data<{
      status: string;
      attemptNo: number;
      otp: { verified: boolean; attemptsLeft: number };
    }>(await internal('POST', `/stops/${s1}/start`, { driverId: me }));
    expect(started).toMatchObject({
      status: 'OUT_FOR_DELIVERY',
      attemptNo: 1,
      otp: { verified: false, attemptsLeft: 5 },
    });
    const code = await codeOf(ships[0]?.orderId ?? '');
    await internal('POST', `/stops/${s1}/start`, { driverId: me }); // repeat: no new code
    expect(await codeOf(ships[0]?.orderId ?? '')).toBe(code);
    expect(
      data<{ receiver: { phone: string | null } }>(
        await internal('GET', `/stops/${s1}?driverId=${me}`),
      ).receiver.phone,
    ).toBe('+919999911111');

    const wrong = await internal('POST', `/stops/${s1}/otp/verify`, {
      driverId: me,
      otp: String((Number(code) + 1) % 1_000_000).padStart(6, '0'),
    });
    expect(wrong.statusCode).toBe(422);
    expect(errorOf(wrong).details).toMatchObject({ reason: 'OTP_INVALID', attemptsLeft: 4 });
    const ok = data<{ otp: { verified: boolean } }>(
      await internal('POST', `/stops/${s1}/otp/verify`, { driverId: me, otp: code }),
    );
    expect(ok.otp.verified).toBe(true);
    expect(
      (await internal('POST', `/stops/${s1}/otp/verify`, { driverId: me, otp: '000000' }))
        .statusCode,
    ).toBe(200);
    const resend = await internal('POST', `/stops/${s1}/otp/resend`, { driverId: me });
    expect(errorOf(resend).details?.reason).toBe('ALREADY_VERIFIED');

    const sourceRef = randomUUID();
    const handover = {
      driverId: me,
      sourceRef,
      receiverName: 'Sita Devi',
      receivedLines: [{ lineNo: 1, qty: 1 }],
      mediaKeys: ['private/logistics/a.jpg', 'private/logistics/b.jpg'],
      signatureKey: null,
      lat: 16.8,
      lng: 81.26,
      occurredAt: new Date(Date.now() - 60_000).toISOString(),
      tempStatus: null,
      arrivalTempC: null,
      handoverPoint: 'Shed gate',
    };
    expect(
      data<{ status: string }>(await internal('POST', `/stops/${s1}/deliver`, handover)).status,
    ).toBe('DELIVERED');
    expect((await internal('POST', `/stops/${s1}/deliver`, handover)).statusCode).toBe(200);
    const pod = await db.wmsPod.findUniqueOrThrow({ where: { shipmentId: s1 } });
    expect(pod).toMatchObject({
      deliveredVia: 'DRIVER_APP',
      sourceRef,
      byOtp: true,
      handoverPoint: 'Shed gate',
    });
    expect(pod.mediaKeys).toHaveLength(2);

    await internal('POST', `/stops/${s2}/start`, { driverId: me });
    expect(
      data<{ status: string }>(
        await internal('POST', `/stops/${s2}/fail`, {
          driverId: me,
          attemptNo: 1,
          reason: 'CUS-01 Customer not available',
        }),
      ).status,
    ).toBe('DELIVERY_FAILED');
    expect(
      (
        await internal('POST', `/stops/${s2}/fail`, {
          driverId: me,
          attemptNo: 1,
          reason: 'CUS-01 Customer not available',
        })
      ).statusCode,
    ).toBe(200);
    const stale = await internal('POST', `/stops/${s2}/fail`, {
      driverId: me,
      attemptNo: 3,
      reason: 'CUS-01',
    });
    expect(errorOf(stale).details).toMatchObject({ reason: 'STALE_ATTEMPT', currentAttempt: 2 });
    const again = data<{ attemptNo: number; otp: { verified: boolean } }>(
      await internal('POST', `/stops/${s2}/start`, { driverId: me }),
    );
    expect(again).toMatchObject({ attemptNo: 2, otp: { verified: false } });

    await internal('POST', `/stops/${s3}/start`, { driverId: me });
    const lead = randomUUID();
    const overridden = await internal('POST', `/stops/${s3}/override`, {
      ...handover,
      sourceRef: randomUUID(),
      actorUserId: lead,
      reason: 'Farmer confirmed on a call; phone dead',
    });
    expect(data<{ status: string }>(overridden).status).toBe('DELIVERED');
    expect(await db.wmsPod.findUniqueOrThrow({ where: { shipmentId: s3 } })).toMatchObject({
      byOtp: false,
      overrideBy: lead,
      deliveredVia: 'DRIVER_APP',
    });
  });

  it('D-67 Phase 5: return scans (not mine / unknown / once under a race x10) → trip assets → confirm marks the rest LOST + reconciled event', async () => {
    const r = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      admin,
      {
        warehouseId: W,
        lines: [
          {
            variantId: A,
            batchNo: `D67E-${TAG}`,
            expiryDate: '2027-08-01',
            qty: 3,
            binId: bins[1],
          },
        ],
      },
      { 'idempotency-key': randomUUID() },
    );
    for (const l of data<{ lines: { batchId: string }[] }>(r).lines)
      await call(app, 'POST', '/wms/stock/quality/release', admin, {
        warehouseId: W,
        batchId: l.batchId,
      });
    const db = app.diContainer.resolve('db');
    const key = randomUUID().slice(0, 6).toUpperCase();
    const [sh1, sh2, lg] = [`SHA-${key}`, `SHB-${key}`, `LGE-${key}`];
    await call(app, 'POST', '/wms/assets', admin, {
      warehouseId: W,
      kind: 'SHIPPER',
      tags: [sh1, sh2],
    });
    await call(app, 'POST', '/wms/assets', admin, { warehouseId: W, kind: 'LOGGER', tags: [lg] });
    const loggerId =
      data<{ id: string; tag: string }[]>(
        await call(app, 'GET', `/wms/assets?warehouseId=${W}&q=${key}`, admin),
      ).find((a) => a.tag === lg)?.id ?? '';
    await call(app, 'POST', `/wms/assets/${loggerId}/calibrations`, admin, {
      calibratedAt: new Date().toISOString().slice(0, 10),
      validUntil: new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10),
      certificateNo: 'CAL-5',
    });
    const p = await toPacking(1);
    await finish(p.shipmentId, [
      { packageType: 'BOX', shipperTag: sh1, loggerSerial: lg, sealNo: 'S-51' },
      { packageType: 'BOX', shipperTag: sh2, sealNo: 'S-52' },
    ]);
    const eligible = (subjectType: 'DRIVER' | 'VEHICLE', subjectId: string) =>
      deliver(app, 'logistics.eligibility_changed.v1', {
        subjectType,
        subjectId,
        eligible: true,
        coldEligible: true,
        reasons: [],
        validUntil: null,
        version: 1,
      });
    const driver = async (name: string, appAccess: boolean) =>
      data<{ id: string }>(
        await call(app, 'POST', '/wms/dispatch/drivers', admin, {
          name,
          phone: `+9193${String(Math.floor(Math.random() * 90_000_000) + 10_000_000)}`,
          warehouseId: W,
          appAccess,
        }),
      ).id;
    const me = await driver('IT Returns Driver', true);
    const other = await driver('IT Other Driver', false);
    await eligible('DRIVER', me);
    const v = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/vehicles', admin, {
        regNo: `AP37E${TAG}`,
        warehouseId: W,
        vehicleClass: 'TRUCK',
        capacityKg: 5000,
      }),
    ).id;
    await eligible('VEHICLE', v);
    const trip = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/trips', admin, {
        warehouseId: W,
        shipmentIds: [p.shipmentId],
        driverId: me,
        vehicleId: v,
      }),
    );
    await legacyTrip(trip.id);
    const confirm = () =>
      call(app, 'POST', `/wms/dispatch/trips/${trip.id}/asset-returns/confirm`, admin, {
        reason: 'Logger not brought back by the driver',
      });
    expect(errorOf(await confirm()).details?.reason).toBe('INVALID_STATE');
    const t0 = await db.wmsTrip.findUniqueOrThrow({ where: { id: trip.id } });
    await deliver(app, 'logistics.custody_changed.v1', {
      custodyId: randomUUID(),
      tripId: trip.id,
      kind: 'PICKUP',
      stopRef: W,
      status: 'ACCEPTED',
      driverId: me,
      vehicleId: v,
      assignmentVersion: t0.assignmentVersion,
      packageIds: [],
      at: new Date().toISOString(),
    });
    const dep = await call(app, 'POST', `/wms/dispatch/trips/${trip.id}/depart`, admin, {});
    expect(dep.statusCode, dep.body).toBe(200);

    const internal = (method: 'GET' | 'POST', url: string, payload?: object) =>
      app.inject({
        method,
        url: `/internal/wms/driver${url}`,
        headers: { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN },
        ...(payload === undefined ? {} : { payload }),
      });
    const scan = (driverId: string, code: string) =>
      internal('POST', '/returns/scan', { driverId, code });
    expect(errorOf(await scan(other, sh1)).details?.reason).toBe('NOT_ON_YOUR_TRIP');
    expect(errorOf(await scan(me, 'NOPE-0000')).details?.reason).toBe('UNKNOWN_ASSET');
    // The same shipper scanned on ten requests at once (lower case too): returned exactly once.
    const race = await Promise.all(Array.from({ length: 10 }, () => scan(me, sh1.toLowerCase())));
    expect(race.filter((x) => x.statusCode === 200)).toHaveLength(1);
    const late = race.filter((x) => x.statusCode === 409);
    expect(late).toHaveLength(9);
    expect(late.every((x) => errorOf(x).details?.reason === 'ALREADY_RETURNED')).toBe(true);
    const sh1Id = (await db.wmsAsset.findFirstOrThrow({ where: { tag: sh1 } })).id;
    expect(await db.wmsAssetMovement.count({ where: { assetId: sh1Id, kind: 'RETURN' } })).toBe(1);
    expect(data<{ status: string }>(await scan(me, sh2)).status).toBe('RETURNED');
    expect(data(await internal('GET', `/trips/${trip.id}/assets?driverId=${me}`))).toMatchObject({
      issued: 1,
      returned: 2,
      lost: 0,
    });
    expect((await internal('GET', `/trips/${trip.id}/assets?driverId=${other}`)).statusCode).toBe(
      404,
    );

    const confirmed = await confirm();
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(data(confirmed)).toMatchObject({
      tripId: trip.id,
      returned: 2,
      lostAssetIds: [loggerId],
    });
    expect((await db.wmsAsset.findUniqueOrThrow({ where: { id: loggerId } })).status).toBe('LOST');
    expect(await db.wmsAssetMovement.count({ where: { assetId: loggerId, kind: 'LOST' } })).toBe(1);
    const ev = (await outbox(app, 'dispatch.trip_assets_reconciled.v1', W)) as {
      tripId: string;
      lostAssetIds: string[];
    }[];
    expect(ev.find((e) => e.tripId === trip.id)?.lostAssetIds).toEqual([loggerId]);
    // A second confirm finds nothing left to mark (no double deduction downstream).
    expect(data<{ lostAssetIds: string[] }>(await confirm()).lostAssetIds).toEqual([]);
  });

  describe('D-75 P4: dispatch wizard, re-delivery legs, courier, gate, tracking link', () => {
    const OPS = [
      ...ALL,
      'logistics.delivery_confirm',
      'logistics.delivery_exception_manage',
      'gate.view',
      'gate.operate',
    ];
    const boss = staff(OPS);
    const second = staff(OPS);
    const idem = () => ({ 'idempotency-key': randomUUID() });
    const reason = (r: { statusCode: number; body: string }) =>
      r.statusCode >= 400 ? (errorOf(r as never).details?.reason ?? String(r.statusCode)) : 'OK';
    const db = () => app.diContainer.resolve('db');
    const row = (sid: string) => app.diContainer.resolve('fulfilmentRepository').shipment(sid);
    const status = async (sid: string) => (await row(sid))?.status;
    const created = (rs: { statusCode: number; body: string }[]) => {
      const r = rs.find((x) => x.statusCode === 201);
      if (r === undefined) throw new Error(rs.map((x) => x.body).join('\n'));
      return data<{ id: string }>(r as never).id;
    };
    let n = 0;

    beforeAll(async () => {
      // Own stock: the D-57b tests above use most of the first receipt.
      const r = await call(
        app,
        'POST',
        '/admin/wms/stock/receipts',
        admin,
        {
          warehouseId: W,
          lines: [
            {
              variantId: A,
              batchNo: `D2-${TAG}`,
              expiryDate: '2027-09-01',
              qty: 60,
              binId: bins[1],
            },
          ],
        },
        idem(),
      );
      expect(r.statusCode, r.body).toBe(201);
      for (const l of data<{ lines: { batchId: string }[] }>(r).lines)
        await call(app, 'POST', '/wms/stock/quality/release', admin, {
          warehouseId: W,
          batchId: l.batchId,
        });
    });

    /** A free truck + a staff driver (no app login): one pair per trip. */
    const fleet = async () => {
      n += 1;
      const regNo = `AP${String(20 + n)}FX${TAG}`;
      const v = await call(app, 'POST', '/wms/dispatch/vehicles', boss, {
        regNo,
        warehouseId: W,
        vehicleClass: 'TRUCK',
        capacityKg: 5000,
      });
      expect(v.statusCode, v.body).toBe(201);
      const d = await call(app, 'POST', '/wms/dispatch/drivers', boss, {
        name: `Driver ${String(n)}`,
        phone: `+91${String(9_100_000_000 + Math.floor(Math.random() * 800_000_000))}`,
        warehouseId: W,
      });
      expect(d.statusCode, d.body).toBe(201);
      return { vehicleId: data<{ id: string }>(v).id, driverId: data<{ id: string }>(d).id, regNo };
    };
    const newTrip = async (shipmentIds: string[], f?: { vehicleId: string; driverId: string }) => {
      const t = f ?? (await fleet());
      return call(app, 'POST', '/wms/dispatch/trips', boss, {
        warehouseId: W,
        shipmentIds,
        vehicleId: t.vehicleId,
        driverId: t.driverId,
      });
    };
    const trip = (id: string, rest = '') => `/wms/dispatch/trips/${id}${rest}`;
    const shipment = (id: string, rest = '') => `/wms/fulfilment/shipments/${id}${rest}`;
    const checklist = async (id: string) =>
      data<{
        assignmentVersion: number;
        canConfirm: boolean;
        confirmation: { current: boolean } | null;
        items: { key: string; ok: boolean; state: string; failing: string[] }[];
      }>(await call(app, 'GET', trip(id, '/checklist'), boss));
    const confirm = (id: string, assignmentVersion: number) =>
      call(app, 'POST', trip(id, '/checklist/confirm'), boss, { assignmentVersion });
    const scanOut = async (id: string) =>
      data<{
        mode: string;
        complete: boolean;
        total: number;
        packages: { code: string; loaded: boolean }[];
      }>(await call(app, 'GET', trip(id, '/scan-out'), boss));
    const scan = (id: string, code: string) =>
      call(app, 'POST', trip(id, '/scan-out'), boss, { code });
    const depart = (id: string) => call(app, 'POST', trip(id, '/depart'), boss, {});

    /** W11.05 → W11.07 for a staff-driver trip: checklist, scan every box, driver ack, depart. */
    const wizard = async (id: string) => {
      const cl = await checklist(id);
      expect(cl.canConfirm, JSON.stringify(cl.items)).toBe(true);
      const c = await confirm(id, cl.assignmentVersion);
      expect(c.statusCode, c.body).toBe(200);
      for (const p of (await scanOut(id)).packages.filter((x) => !x.loaded)) {
        const r = await scan(id, p.code);
        expect(r.statusCode, r.body).toBe(200);
      }
      const ack = await call(app, 'POST', trip(id, '/acknowledge'), boss, { name: 'Ramu' });
      expect(ack.statusCode, ack.body).toBe(200);
      const dep = await depart(id);
      expect(dep.statusCode, dep.body).toBe(200);
    };

    it('new trip: checklist → confirm vs a change (stale) → scan-out x10 one box → driver ack → depart; board reads', async () => {
      const s1 = await readyShipment(2);
      const s2 = await readyShipment(1);
      const res = await newTrip([s1.shipmentId]);
      expect(res.statusCode, res.body).toBe(201);
      const t = data<{ id: string; flowVersion: number }>(res);
      expect(t.flowVersion).toBe(1);
      expect(reason(await depart(t.id))).toBe('CHECKLIST_NOT_CONFIRMED');

      const cl = await checklist(t.id);
      expect(cl).toMatchObject({ canConfirm: true, confirmation: null });
      expect(cl.items.map((i) => `${i.key}:${String(i.ok)}`)).toEqual([
        'PAYMENT:true',
        'QA_RELEASE:true',
        'PACKING_QC:true',
        'INVOICE:true',
        'EWAY_BILL:true',
        'FIT:true',
      ]);
      expect(reason(await confirm(t.id, cl.assignmentVersion + 1))).toBe('ASSIGNMENT_CHANGED');
      // Confirm while a shipment is added: whichever wins, no confirmation is current for the new load.
      const [c1, add] = await Promise.all([
        confirm(t.id, cl.assignmentVersion),
        call(app, 'POST', trip(t.id, '/shipments'), boss, { shipmentIds: [s2.shipmentId] }),
      ]);
      expect(add.statusCode, add.body).toBe(200);
      expect(['OK', 'ASSIGNMENT_CHANGED']).toContain(reason(c1));
      const after = await checklist(t.id);
      expect(after.assignmentVersion).not.toBe(cl.assignmentVersion);
      expect(after.confirmation?.current ?? false).toBe(false);
      expect(reason(await depart(t.id))).toBe('CHECKLIST_NOT_CONFIRMED');
      expect((await confirm(t.id, after.assignmentVersion)).statusCode).toBe(200);

      expect(reason(await depart(t.id))).toBe('SCAN_OUT_INCOMPLETE');
      const so = await scanOut(t.id);
      expect(so).toMatchObject({ mode: 'STAFF_SCAN', complete: false, total: 3 });
      expect(reason(await call(app, 'POST', trip(t.id, '/acknowledge'), boss, {}))).toBe(
        'SCAN_OUT_INCOMPLETE',
      );
      const box1 = so.packages[0]?.code ?? '';
      expect(reason(await scan(t.id, 'SHP-NOPE-01'))).toBe('NOT_ON_TRIP');
      expect(reason(await scan(t.id, box1.replace(/-\d+$/, '-99')))).toBe('UNKNOWN_PACKAGE');
      const race = await Promise.all(Array.from({ length: 10 }, () => scan(t.id, box1)));
      expect(race.map(reason).sort()).toEqual([...Array<string>(9).fill('ALREADY_LOADED'), 'OK']);
      for (const p of so.packages.slice(1)) expect((await scan(t.id, p.code)).statusCode).toBe(200);
      const logs = await db().$queryRaw<{ result: string; n: number }[]>`
        SELECT "result", count(*)::int AS n FROM "warehouse_scan_logs"
        WHERE "tripId" = ${t.id}::uuid AND "stage" = 'LOAD' GROUP BY "result"`;
      expect(Object.fromEntries(logs.map((l) => [l.result, l.n]))).toEqual({
        OK: 3,
        ALREADY_LOADED: 9,
        NOT_ON_TRIP: 1,
        UNKNOWN_PACKAGE: 1,
      });
      expect(reason(await depart(t.id))).toBe('DRIVER_ACK_MISSING');
      expect(
        (await call(app, 'POST', trip(t.id, '/acknowledge'), boss, { name: 'Ramu' })).statusCode,
      ).toBe(200);
      const detail = data<{ steps: { key: string; done: boolean }[]; blockers: string[] }>(
        await call(app, 'GET', trip(t.id), boss),
      );
      expect(detail.blockers).toEqual([]);
      // No planned departure was given: SCHEDULE is shown open but never blocks.
      expect(detail.steps.filter((x) => !x.done).map((x) => x.key)).toEqual([
        'SCHEDULE',
        'CONFIRM',
      ]);
      const board = async (tab: string) =>
        data<{ shipmentId: string }[]>(
          await call(app, 'GET', `/wms/dispatch/board?tab=${tab}&warehouseId=${W}`, boss),
        ).map((x) => x.shipmentId);
      expect(await board('assigned')).toEqual(
        expect.arrayContaining([s1.shipmentId, s2.shipmentId]),
      );
      expect(await board('ready')).not.toContain(s1.shipmentId);

      const dep = await depart(t.id);
      expect(dep.statusCode, dep.body).toBe(200);
      expect(await status(s1.shipmentId)).toBe('DISPATCHED');
      expect(await board('in_transit')).toEqual(
        expect.arrayContaining([s1.shipmentId, s2.shipmentId]),
      );
      const kpis = data<{ tripsInTransit: number; shipmentsInTransit: number }>(
        await call(app, 'GET', `/wms/dispatch/board/kpis?warehouseId=${W}`, boss),
      );
      expect(kpis.tripsInTransit).toBeGreaterThanOrEqual(1);
      expect(kpis.shipmentsInTransit).toBeGreaterThanOrEqual(2);
      // D-78 C43 / C45
      const k2 = kpis as unknown as {
        dispatchedToday: number;
        delta: { basis: string };
        statusMix: unknown[];
        podMix: unknown[];
      };
      expect(k2.dispatchedToday).toBeGreaterThanOrEqual(2);
      expect(k2).toMatchObject({ delta: { basis: 'YESTERDAY' } });
      expect(k2.statusMix).toHaveLength(4);
      expect(k2.podMix).toHaveLength(3);
      const none = data<{ dispatchedToday: number }>(
        await call(app, 'GET', `/wms/dispatch/board/kpis?warehouseId=${W}&channel=NOPE`, boss),
      );
      expect(none.dispatchedToday).toBe(0);
      expect(
        await (async () =>
          data<unknown[]>(
            await call(
              app,
              'GET',
              `/wms/dispatch/board?tab=in_transit&warehouseId=${W}&channel=NOPE`,
              boss,
            ),
          ))(),
      ).toHaveLength(0);
      const row = data<
        { shipmentId: string; priority: string; packages: number; pallets: number }[]
      >(await call(app, 'GET', `/wms/dispatch/board?tab=in_transit&warehouseId=${W}`, boss)).find(
        (x) => x.shipmentId === s1.shipmentId,
      );
      expect(row?.priority).toBe('STANDARD');
      expect(row?.packages).toBeGreaterThanOrEqual(1);
      const tripRow = data<
        { id: string; stopsTotal: number; stopsDone: number; packages: number }[]
      >(await call(app, 'GET', `/wms/dispatch/trips?warehouseId=${W}&page=1&limit=100`, boss)).find(
        (x) => x.id === t.id,
      );
      expect(tripRow).toMatchObject({ stopsTotal: 2, stopsDone: 0 });
      expect(tripRow?.packages).toBeGreaterThanOrEqual(2);
      const feed = data<{ shipmentId: string; toStatus: string }[]>(
        await call(app, 'GET', `/wms/dispatch/activity?warehouseId=${W}`, boss),
      );
      expect(feed.some((x) => x.shipmentId === s1.shipmentId && x.toStatus === 'DISPATCHED')).toBe(
        true,
      );
      const ready = data<{ trip: { id: string; leg: number } | null }>(
        await call(app, 'GET', `/wms/dispatch/shipments/${s1.shipmentId}/readiness`, boss),
      );
      expect(ready.trip).toMatchObject({ id: t.id, leg: 1 });
      const link = await call(app, 'GET', shipment(s1.shipmentId, '/tracking-link'), boss);
      expect(data(link)).toMatchObject({ status: 'ACTIVE' });
      const token = (
        await db().wmsTrackingLink.findUniqueOrThrow({ where: { shipmentId: s1.shipmentId } })
      ).token;
      expect(link.body).not.toContain(token);
    });

    it('courier: one consignment per shipment under x10, AWB unique per carrier, handover x2 dispatches once', async () => {
      const courier = data<{ id: string }>(
        await call(app, 'POST', '/wms/dispatch/carriers', boss, {
          name: `Swift ${TAG}`,
          type: 'COURIER',
        }),
      );
      const s = await readyShipment(2);
      const no = (await row(s.shipmentId))?.shipmentNo ?? '';
      const book = (awbNo: string, shipmentId = s.shipmentId) =>
        call(
          app,
          'POST',
          '/wms/dispatch/courier-consignments',
          boss,
          { shipmentId, carrierId: courier.id, awbNo },
          idem(),
        );
      const runs = await Promise.all(
        Array.from({ length: 10 }, (_, i) => book(`AWB${TAG}${String(i).padStart(4, '0')}`)),
      );
      expect(runs.map(reason).sort()).toEqual([
        ...Array<string>(9).fill('CONSIGNMENT_EXISTS'),
        'OK',
      ]);
      const id = created(runs);
      const c = data<{ awbNo: string }>(
        await call(app, 'GET', `/wms/dispatch/courier-consignments/${id}`, boss),
      );
      const other = await readyShipment(1);
      expect(reason(await book(c.awbNo, other.shipmentId))).toBe('DUPLICATE_AWB');
      // A courier shipment cannot also go on a trip.
      expect(reason(await newTrip([s.shipmentId]))).toBe('ON_COURIER');

      const hand = (codes: string[]) =>
        call(app, 'POST', `/wms/dispatch/courier-consignments/${id}/handover`, boss, { codes });
      expect(reason(await hand([`${no}-01`]))).toBe('HANDOVER_INCOMPLETE');
      const calls = orderService.invoiceCalls.length;
      const both = await Promise.all([0, 1].map(() => hand([`${no}-01`, `${no}-02`])));
      expect(both.map(reason).sort()).toEqual(['INVALID_STATE', 'OK']);
      expect(await status(s.shipmentId)).toBe('DISPATCHED');
      const mine = orderService.invoiceCalls
        .slice(calls)
        .filter((x) => x.shipmentId === s.shipmentId);
      expect(new Set(mine.map((x) => x.linesHash)).size).toBe(1);
      expect((await row(s.shipmentId))?.invoiceDocNo).toBe(
        orderService.invoices.get(s.shipmentId)?.docNo,
      );
      expect(
        data<{ status: string }>(
          await call(app, 'GET', `/wms/dispatch/courier-consignments/${id}`, boss),
        ).status,
      ).toBe('HANDED_OVER');
      expect(
        reason(
          await call(app, 'POST', `/wms/dispatch/courier-consignments/${id}/cancel`, boss, {
            reason: 'Booked by mistake',
          }),
        ),
      ).toBe('INVALID_STATE');
    });

    it('gate: link x2 is one link, another truck refused, pass-out before depart refused, after depart pass-out + exit', async () => {
      const s = await readyShipment(1);
      const f = await fleet();
      const t = created([await newTrip([s.shipmentId], f)]);
      const gs = await call(
        app,
        'POST',
        '/wms/gate/shipments',
        boss,
        {
          warehouseId: W,
          purpose: 'DISPATCH_TRIP',
          transportType: 'TRUCK',
          etaAt: new Date(Date.now() + 600_000).toISOString(),
          plannedVehicleRegNo: f.regNo,
        },
        idem(),
      );
      expect(gs.statusCode, gs.body).toBe(201);
      const ge = await call(
        app,
        'POST',
        '/wms/gate/entries',
        boss,
        {
          shipmentId: data<{ id: string }>(gs).id,
          vehicleRegNo: f.regNo,
          vehicleType: 'TRUCK',
          driverName: 'Driver Ramu',
          driverMobile: '9876543210',
          dockDoorId: doorId,
        },
        idem(),
      );
      expect(ge.statusCode, ge.body).toBe(201);
      const entryId = data<{ entry: { id: string } }>(ge).entry.id;
      const link = (tripId: string) =>
        call(app, 'POST', trip(tripId, '/gate-entry'), boss, { gateEntryId: entryId });
      const both = await Promise.all([link(t), link(t)]);
      expect(both.map((r) => r.statusCode)).toEqual([200, 200]);
      expect(await db().wmsTripGateEntry.count({ where: { gateEntryId: entryId } })).toBe(1);
      const s2 = await readyShipment(1);
      expect(reason(await link(created([await newTrip([s2.shipmentId])])))).toBe(
        'VEHICLE_MISMATCH',
      );

      const out = () =>
        call(app, 'POST', `/wms/gate/entries/${entryId}/outward-pass`, boss, {}, idem());
      expect(reason(await out())).toBe('TRIP_NOT_DEPARTED');
      await wizard(t);
      const o = await out();
      expect(o.statusCode, o.body).toBe(200);
      const ex = await call(app, 'POST', `/wms/gate/entries/${entryId}/exit`, boss, {}, idem());
      expect(ex.statusCode, ex.body).toBe(200);
      const wb = data<{ gateEntry: { id: string } | null }>(
        await call(app, 'GET', trip(t, '/weighbridge'), boss),
      );
      expect(wb.gateEntry?.id).toBe(entryId);
    });

    it('failed delivery → REATTEMPT (not the reporter, x2 once) → leg 2 on a new trip (two trips at once: one) → fails again → no third trip → RETURN', async () => {
      const s = await readyShipment(2);
      const t1 = created([await newTrip([s.shipmentId])]);
      await wizard(t1);
      const token = (
        await db().wmsTrackingLink.findUniqueOrThrow({ where: { shipmentId: s.shipmentId } })
      ).token;
      expect(
        (await call(app, 'POST', shipment(s.shipmentId, '/out-for-delivery'), boss)).statusCode,
      ).toBe(200);
      const failed = await call(app, 'POST', shipment(s.shipmentId, '/delivery-failed'), boss, {
        reason: 'Farm gate locked',
      });
      expect(failed.statusCode, failed.body).toBe(200);
      const openEx = async () => {
        const rows = data<{ id: string; version: number }[]>(
          await call(
            app,
            'GET',
            `/wms/fulfilment/exceptions?shipmentId=${s.shipmentId}&type=DELIVERY&status=OPEN`,
            boss,
          ),
        );
        expect(rows).toHaveLength(1);
        // The version (needed for REATTEMPT / RETURN) comes with the detail.
        return data<{ id: string; version: number }>(
          await call(app, 'GET', `/wms/fulfilment/exceptions/${rows[0]?.id ?? ''}`, boss),
        );
      };
      const slot = {
        slotStart: new Date(Date.now() + 86_400_000).toISOString(),
        slotEnd: new Date(Date.now() + 86_400_000 + 4 * 3_600_000).toISOString(),
      };
      const resolve = (
        who: string,
        e: { id: string; version: number },
        action: 'REATTEMPT' | 'RETURN',
      ) =>
        call(app, 'POST', `/wms/fulfilment/exceptions/${e.id}/resolve`, who, {
          action,
          params: action === 'REATTEMPT' ? slot : { buyerFault: true },
          expectedVersion: e.version,
        });
      const e1 = await openEx();
      const two = await Promise.all([
        resolve(second, e1, 'REATTEMPT'),
        resolve(second, e1, 'REATTEMPT'),
      ]);
      expect(two.filter((r) => r.statusCode === 200)).toHaveLength(1);
      expect(['INVALID_STATE', 'VERSION_CONFLICT']).toContain(
        two.map(reason).find((x) => x !== 'OK'),
      );
      expect((await row(s.shipmentId))?.rescheduledFor).not.toBeNull();

      // Leg 1 is still on the road: refused until that trip closes.
      expect(reason(await newTrip([s.shipmentId]))).toBe('ON_ANOTHER_TRIP');
      expect((await call(app, 'POST', trip(t1, '/complete'), boss)).statusCode).toBe(200);
      const [fa, fb] = await Promise.all([fleet(), fleet()]);
      const legs = await Promise.all([newTrip([s.shipmentId], fa), newTrip([s.shipmentId], fb)]);
      expect(legs.map(reason).sort()).toEqual(['OK', 'ON_ANOTHER_TRIP']);
      const t2 = created(legs);
      expect(
        (
          await db().wmsTripShipment.findFirstOrThrow({
            where: { tripId: t2, shipmentId: s.shipmentId },
          })
        ).leg,
      ).toBe(2);
      // The boxes are scanned out again on the new truck (the leg-1 load was reset).
      expect((await scanOut(t2)).packages.every((p) => !p.loaded)).toBe(true);
      expect((await checklist(t2)).items.find((i) => i.key === 'INVOICE')?.state).toBe('ISSUED');
      const calls = orderService.invoiceCalls.length;
      await wizard(t2);
      // Leg 2: no invoice saga, no stock move; the stop starts from DELIVERY_FAILED.
      expect(orderService.invoiceCalls.length).toBe(calls);
      expect(await status(s.shipmentId)).toBe('DELIVERY_FAILED');
      // The customer's link survives the re-attempt (no rotate).
      expect(
        (await db().wmsTrackingLink.findUniqueOrThrow({ where: { shipmentId: s.shipmentId } }))
          .token,
      ).toBe(token);
      expect((await call(app, 'GET', `/public/track/${token}`)).statusCode).toBe(200);

      expect(
        (await call(app, 'POST', shipment(s.shipmentId, '/out-for-delivery'), boss)).statusCode,
      ).toBe(200);
      expect(
        (
          await call(app, 'POST', shipment(s.shipmentId, '/delivery-failed'), boss, {
            reason: 'Nobody at the farm',
          })
        ).statusCode,
      ).toBe(200);
      expect((await row(s.shipmentId))?.rescheduledFor).toBeNull();
      // W18.09: leg 1 counts as returned (a later leg); leg 2 failed with no decision yet → a note.
      const c1 = data<{ packages: { loaded: number; returned: number; difference: number } }>(
        await call(app, 'GET', trip(t1, '/closure'), boss),
      );
      expect(c1.packages.difference).toBe(0);
      expect(c1.packages.returned).toBe(c1.packages.loaded);
      expect(reason(await call(app, 'POST', trip(t2, '/complete'), boss))).toBe(
        'CLOSURE_NOTE_REQUIRED',
      );
      expect(
        (
          await call(app, 'POST', trip(t2, '/complete'), boss, {
            closureNote: 'Failed again; decision pending',
          })
        ).statusCode,
      ).toBe(200);
      const third = await newTrip([s.shipmentId]);
      expect(third.statusCode, third.body).toBe(422);
      expect(third.body).toContain('re-delivery slot');
      const att = data<{
        deliveryAttempts: number;
        items: { attemptNo: number; decision: string | null }[];
      }>(await call(app, 'GET', shipment(s.shipmentId, '/delivery-attempts'), boss));
      expect(att.items.map((a) => a.attemptNo).sort()).toEqual([1, 2]);
      expect(att.items.find((a) => a.attemptNo === 1)?.decision).toBe('REATTEMPT');

      const back = await resolve(second, await openEx(), 'RETURN');
      expect(back.statusCode, back.body).toBe(200);
      expect(await status(s.shipmentId)).toBe('RETURNED_TO_WAREHOUSE');
      expect((await call(app, 'GET', `/public/track/${token}`)).statusCode).toBe(410);
      // D-80 P8: the warehouse's "the buyer caused it" reaches order-service with the return.
      const rto = await db().wmsReturn.findFirstOrThrow({ where: { shipmentId: s.shipmentId } });
      expect(rto.buyerFault).toBe(true);
      expect(
        (await outbox(app, 'warehouse.return_updated.v1', W)).find((e) => e.returnId === rto.id),
      ).toMatchObject({ type: 'RTO', buyerFault: true });
    });

    it('tracking link: public page, rotate x2 leaves one live token (old 410); notify at most 3 an hour, ids only', async () => {
      const s = await readyShipment(1);
      const t = created([await newTrip([s.shipmentId])]);
      await wizard(t);
      const token0 = (
        await db().wmsTrackingLink.findUniqueOrThrow({ where: { shipmentId: s.shipmentId } })
      ).token;
      const pub = await call(app, 'GET', `/public/track/${token0}`);
      expect(pub.statusCode, pub.body).toBe(200);
      expect(data(pub)).toMatchObject({ status: 'DISPATCHED', position: null, district: 'Eluru' });
      expect(pub.body).not.toContain('+9199999');
      expect((await call(app, 'GET', '/public/track/not-a-real-token-123')).statusCode).toBe(410);

      const rot = await Promise.all(
        [0, 1].map(() => call(app, 'POST', shipment(s.shipmentId, '/tracking-link'), boss)),
      );
      expect(rot.map((r) => r.statusCode)).toEqual([200, 200]);
      const links = await db().wmsTrackingLink.findMany({ where: { shipmentId: s.shipmentId } });
      expect(links).toHaveLength(1);
      const token1 = links[0]?.token ?? '';
      expect(token1).not.toBe(token0);
      expect(rot.map((r) => r.body).join('')).not.toContain(token1);
      expect((await call(app, 'GET', `/public/track/${token0}`)).statusCode).toBe(410);
      expect((await call(app, 'GET', `/public/track/${token1}`)).statusCode).toBe(200);

      const notify = (template: string) =>
        call(app, 'POST', shipment(s.shipmentId, '/notify'), boss, { template, channel: 'SMS' });
      expect(reason(await notify('shipment.slot_confirmed'))).toBe('NO_SLOT');
      const runs = await Promise.all(
        Array.from({ length: 5 }, () => notify('shipment.dispatched')),
      );
      expect(runs.map(reason).sort()).toEqual(['NOTIFY_LIMIT', 'NOTIFY_LIMIT', 'OK', 'OK', 'OK']);
      const events = (
        await db().outboxEvent.findMany({
          where: { type: 'shipment.notify_requested.v1' },
          select: { payload: true },
        })
      )
        .map((r) => (r.payload as { data: Record<string, unknown> }).data)
        .filter((d) => d.shipmentId === s.shipmentId);
      expect(events).toHaveLength(3);
      expect(JSON.stringify(events)).not.toContain(token1);
      expect(
        data(await call(app, 'GET', shipment(s.shipmentId, '/notifications'), boss)),
      ).toMatchObject({
        available: false,
        items: [],
      });
    });

    it('e-way bill: required over the threshold, valid until departure, replaced under x2, cancelled', async () => {
      const s = await readyShipment(1);
      await db().wmsShipment.update({ where: { id: s.shipmentId }, data: { value: '60000.00' } });
      const t = created([await newTrip([s.shipmentId])]);
      const eway = async () => (await checklist(t)).items.find((i) => i.key === 'EWAY_BILL');
      expect(await eway()).toMatchObject({ ok: false, state: 'MISSING_OR_EXPIRING' });
      expect((await checklist(t)).canConfirm).toBe(false);
      const add = (days: number) =>
        call(
          app,
          'POST',
          shipment(s.shipmentId, '/documents'),
          boss,
          {
            docType: 'EWAY_BILL',
            refNo: '123456789012',
            validUntil: new Date(Date.now() + days * 86_400_000).toISOString(),
          },
          idem(),
        );
      expect((await add(1)).statusCode).toBe(201);
      expect(await eway()).toMatchObject({ ok: true, state: 'ENTERED' });
      // Departure moved past the validity → expiring again.
      await db().wmsTrip.update({
        where: { id: t },
        data: { plannedDepartAt: new Date(Date.now() + 2 * 86_400_000) },
      });
      expect(await eway()).toMatchObject({ ok: false, state: 'MISSING_OR_EXPIRING' });
      const two = await Promise.all([add(3), add(3)]);
      expect(two.map((r) => r.statusCode)).toEqual([201, 201]);
      expect(
        await db().wmsShipmentDocument.count({
          where: { shipmentId: s.shipmentId, status: 'ACTIVE' },
        }),
      ).toBe(1);
      expect(await eway()).toMatchObject({ ok: true, state: 'ENTERED' });
      const docs = data<{ ewayBill: { docId: string | null; status: string } }>(
        await call(app, 'GET', shipment(s.shipmentId, '/documents'), boss),
      );
      expect(docs.ewayBill.status).toBe('ENTERED');
      const cancel = await call(
        app,
        'POST',
        shipment(s.shipmentId, `/documents/${docs.ewayBill.docId ?? ''}/cancel`),
        boss,
        { reason: 'Wrong vehicle number on the bill' },
      );
      expect(cancel.statusCode, cancel.body).toBe(200);
      expect(await eway()).toMatchObject({ ok: false });
      expect(
        reason(
          await call(
            app,
            'POST',
            shipment(s.shipmentId, '/documents'),
            boss,
            {
              docType: 'EWAY_BILL',
              refNo: '12345',
              validUntil: new Date(Date.now() + 86_400_000).toISOString(),
            },
            idem(),
          ),
        ),
      ).toBe('422');
    });
    describe('D-84: invoice when the shipment is ready', () => {
      const setting = (values: object) =>
        call(app, 'PUT', `/admin/wms/fulfilment/settings?scope=${W}`, admin, values);
      const invoiceJob = (orderId: string, attempt = 3) =>
        app.diContainer.resolve('fulfilmentInvoices').runOrder(orderId, attempt);
      const papers = async (shipmentId: string) =>
        data<{
          invoice: {
            status: string;
            docNo: string | null;
            error: string | null;
            canRetry: boolean;
          };
          draft: { status: string; error: string | null };
          einvoice: { status: string; irn: string | null };
          block: { reason: string; message: string } | null;
          ewayBill: { docId: string | null; status: string };
        }>(await call(app, 'GET', shipment(shipmentId, '/documents'), boss));
      const listed = async (shipmentId: string) =>
        data<{ shipmentId: string; blockReason: string | null; invoiceNo: string | null }[]>(
          await call(
            app,
            'GET',
            `/wms/fulfilment/processing?warehouseId=${W}&stage=ready&limit=100`,
            boss,
          ),
        ).find((x) => x.shipmentId === shipmentId);
      const addEway = (shipmentId: string) =>
        call(
          app,
          'POST',
          shipment(shipmentId, '/documents'),
          boss,
          {
            docType: 'EWAY_BILL',
            refNo: '123456789012',
            validUntil: new Date(Date.now() + 86_400_000).toISOString(),
          },
          idem(),
        );
      /** Checklist, scan and driver for a new-flow trip: everything but the departure. */
      const readyTrip = async (shipmentId: string) => {
        const t = created([await newTrip([shipmentId])]);
        await legacyTrip(t);
        return t;
      };
      const departs = (t: string) => call(app, 'POST', trip(t, '/depart'), boss, {});
      const monthEnd = () => app.diContainer.resolve('fulfilmentMonthEnd');
      /** 23:40 IST on the last day of this month. */
      const lastEvening = () => {
        const ist = new Date(Date.now() + 330 * 60_000);
        return new Date(
          Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + 1, 0, 23, 40) - 330 * 60_000,
        );
      };

      beforeAll(async () => {
        const put = await setting({ 'fulfilment.invoiceAt': 'READY_TO_DISPATCH' });
        expect(put.statusCode, put.body).toBe(200);
      });
      afterAll(async () => {
        accounting.refusal = null;
        orderService.invoiceExtra = {};
        orderService.invoicePaise = 4_000_000;
        await setting({
          'fulfilment.invoiceAt': 'CONFIRMATION',
          'fulfilment.requireIrn': false,
        });
      });

      it('no invoice before the goods are packed; then invoice + draft; no vendor rate keeps it here', async () => {
        const packing = await toPacking(2);
        await invoiceJob(packing.orderId);
        expect((await papers(packing.shipmentId)).invoice).toMatchObject({
          status: 'NOT_ISSUED',
          docNo: null,
        });
        await finish(packing.shipmentId, [{ packageType: 'BAG', count: 2 }]);
        expect((await papers(packing.shipmentId)).invoice.status).toBe('PENDING');

        accounting.refusal = 'DP: no vendor rate';
        await expect(invoiceJob(packing.orderId, 1)).rejects.toMatchObject({
          details: { reason: 'INVOICE_RETRY' },
        });
        await invoiceJob(packing.orderId);
        const failed = await papers(packing.shipmentId);
        expect(failed.invoice).toMatchObject({ status: 'ISSUED', canRetry: true });
        expect(failed.draft).toEqual({ status: 'FAILED', error: 'DP: no vendor rate' });
        expect(failed.block).toEqual({ reason: 'DRAFT_FAILED', message: 'DP: no vendor rate' });
        expect(await listed(packing.shipmentId)).toMatchObject({
          blockReason: 'DP: no vendor rate',
          invoiceNo: failed.invoice.docNo,
        });
        const t = await readyTrip(packing.shipmentId);
        expect(reason(await departs(t))).toBe('INVOICE_NOT_READY');

        accounting.refusal = null;
        expect(
          (await call(app, 'POST', shipment(packing.shipmentId, '/invoice'), boss)).statusCode,
        ).toBe(200);
        await invoiceJob(packing.orderId);
        const fine = await papers(packing.shipmentId);
        expect(fine.draft).toEqual({ status: 'READY', error: null });
        expect(fine.block).toBeNull();
        expect(fine.einvoice.status).toBe('NOT_REQUIRED');
        expect((await listed(packing.shipmentId))?.blockReason).toBeNull();
        expect(accounting.drafts.at(-1)).toMatchObject({
          shipmentId: packing.shipmentId,
          invoiceNo: fine.invoice.docNo,
        });
        const left = await departs(t);
        expect(left.statusCode, left.body).toBe(200);
      });

      it('courier handover: e-way bill above the limit, IRN for a business buyer when switched on', async () => {
        const s = await readyShipment(1);
        orderService.invoicePaise = 6_000_000;
        orderService.invoiceExtra = { buyerGstin: '37AABCG1234F1Z5', irn: null };
        await setting({ 'fulfilment.requireIrn': true });
        await invoiceJob(s.orderId);
        const carrier = data<{ id: string }>(
          await call(app, 'POST', '/wms/dispatch/carriers', boss, {
            name: `Ready courier ${TAG}`,
            type: 'COURIER',
          }),
        );
        const booked = data<{ id: string }>(
          await call(
            app,
            'POST',
            '/wms/dispatch/courier-consignments',
            boss,
            { shipmentId: s.shipmentId, carrierId: carrier.id, awbNo: `AWBR${TAG}` },
            idem(),
          ),
        );
        const no = (await row(s.shipmentId))?.shipmentNo ?? '';
        const hand = () =>
          call(app, 'POST', `/wms/dispatch/courier-consignments/${booked.id}/handover`, boss, {
            codes: [`${no}-01`],
          });
        expect(reason(await hand())).toBe('IRN_MISSING');
        const waiting = await papers(s.shipmentId);
        expect(waiting.block?.reason).toBe('IRN_MISSING');
        expect(waiting.einvoice.status).toBe('NOT_ENTERED');
        expect(waiting.ewayBill.status).toBe('NOT_ENTERED'); // the invoice total decides
        const irn = {
          irn: 'a'.repeat(64),
          ackNo: '112610012345678',
          ackDate: new Date().toISOString(),
          signedQr: 'x'.repeat(120),
        };
        const enter = (body: object, user = boss) =>
          call(app, 'POST', shipment(s.shipmentId, '/irn'), user, body);
        expect((await enter({ ...irn, irn: '12' })).statusCode).toBe(422);
        const looker = staff([], { [W]: ['fulfilment.view'] });
        expect((await enter(irn, looker)).statusCode).toBe(403);
        const entered = await enter(irn);
        expect(entered.statusCode, entered.body).toBe(200);
        expect((await papers(s.shipmentId)).block?.reason).toBe('EWAY_BILL_MISSING');
        expect((await papers(s.shipmentId)).einvoice).toMatchObject({
          status: 'ENTERED',
          irn: irn.irn,
        });
        expect(reason(await hand())).toBe('EWAY_BILL_MISSING');
        expect((await addEway(s.shipmentId)).statusCode).toBe(201);
        expect((await papers(s.shipmentId)).block).toBeNull();
        const ok = await hand();
        expect(ok.statusCode, ok.body).toBe(200);
        expect(await status(s.shipmentId)).toBe('DISPATCHED');
        orderService.invoiceExtra = {};
        orderService.invoicePaise = 4_000_000;
        await setting({ 'fulfilment.requireIrn': false });
      });

      it('month end: what has not left is voided for its month, gets new papers, and cannot leave in between', async () => {
        const s = await readyShipment(1);
        const gone = await readyShipment(1);
        await invoiceJob(s.orderId);
        await invoiceJob(gone.orderId);
        await addEway(s.shipmentId);
        const first = (await papers(s.shipmentId)).invoice.docNo;
        const goneTrip = await readyTrip(gone.shipmentId);
        expect((await departs(goneTrip)).statusCode).toBe(200);

        // Not the last evening: nothing to do.
        expect((await monthEnd().run(new Date(), W)).voided).toBe(0);
        const at = lastEvening();
        const mine = (await monthEnd().pending(at, [W]))[0]?.shipments.map((x) => x.id);
        expect(mine).toContain(s.shipmentId);
        expect(mine).not.toContain(gone.shipmentId);

        // order-service down: reported, the shipment is held, the next run repairs it.
        orderService.voidAnswer = 'UNAVAILABLE';
        const down = await monthEnd().run(at, W);
        expect(down.failed.map((f) => f.shipmentId)).toContain(s.shipmentId);
        const t = await readyTrip(s.shipmentId);
        expect(reason(await departs(t))).toBe('INVOICE_NOT_READY');
        orderService.voidAnswer = null;

        const runs = await Promise.all([monthEnd().run(at, W), monthEnd().run(at, W)]);
        expect(runs.flatMap((r) => r.failed)).toEqual([]);
        const month = at.toISOString().slice(0, 7);
        expect(orderService.voids.filter((v) => v.shipmentId === s.shipmentId)).toEqual(
          expect.arrayContaining([{ shipmentId: s.shipmentId, month }]),
        );
        const between = await papers(s.shipmentId);
        expect(between.invoice.docNo).toBeNull();
        expect(between.ewayBill.docId).toBeNull();
        expect(reason(await departs(t))).toBe('INVOICE_NOT_READY');

        // After midnight the job issues again: a new number, a new draft, and it may leave.
        await invoiceJob(s.orderId);
        const after = await papers(s.shipmentId);
        expect(after.invoice.docNo).not.toBe(first);
        expect(after.draft.status).toBe('READY');
        expect((await departs(t)).statusCode).toBe(200);
      });

      it('settings: bad cut-off or a title cut-over in the past are refused; warehouse staff see month end', async () => {
        expect((await setting({ 'fulfilment.monthEndCutoff': '25:00' })).statusCode).toBe(422);
        expect((await setting({ 'fulfilment.invoiceAt': 'SOMETIME' })).statusCode).toBe(422);
        const past = await call(app, 'PUT', '/admin/wms/fulfilment/settings', admin, {
          'fulfilment.titleCutoverAt': '2026-01-01T00:00:00.000Z',
        });
        expect(past.statusCode).toBe(422);
        const screen = await call(app, 'GET', `/wms/fulfilment/month-end?warehouseId=${W}`, boss);
        expect(screen.statusCode, screen.body).toBe(200);
        const outsider = staff([], { [randomUUID()]: ['fulfilment.view'] });
        const other = await call(
          app,
          'GET',
          `/wms/fulfilment/month-end?warehouseId=${W}`,
          outsider,
        );
        // Another warehouse's staff cannot even tell that this one exists.
        expect(other.statusCode).toBe(404);
      });
    });

    describe('D-75 P5: fleet (W18)', () => {
      /** Delivers without an OTP (deliver-override) for the closure test. */
      const ops = staff([...OPS, 'logistics.delivery_override']);
      const vehicleRow = (id: string) => db().wmsVehicle.findUniqueOrThrow({ where: { id } });
      const tripVersion = async (id: string) =>
        (await db().wmsTrip.findUniqueOrThrow({ where: { id } })).version;
      /** IST calendar day, `d` days from today. */
      const istDay = (d = 0) =>
        new Date(Date.now() + 330 * 60_000 + d * 86_400_000).toISOString().slice(0, 10);
      const patchVehicle = async (id: string, body: object) =>
        call(app, 'PATCH', `/wms/dispatch/vehicles/${id}`, boss, {
          ...body,
          expectedVersion: (await vehicleRow(id)).version,
        });
      /** A trip with explicit stops: one per shipment, in the order given. */
      const stopsTrip = async (shipmentIds: string[]) => {
        const f = await fleet();
        return created([
          await call(app, 'POST', '/wms/dispatch/trips', boss, {
            warehouseId: W,
            shipmentIds,
            vehicleId: f.vehicleId,
            driverId: f.driverId,
            routeStops: shipmentIds.map((shipmentId, i) => ({
              name: `Farm ${String(i + 1)}`,
              lat: 16.8 + i / 100,
              lng: 81.2,
              shipmentId,
            })),
          }),
        ]);
      };
      const board = async (regNo: string, rest = '') =>
        data<
          {
            vehicleId: string;
            status: string;
            driver: { id: string } | null;
            trip: { id: string } | null;
          }[]
        >(
          await call(
            app,
            'GET',
            `/wms/dispatch/fleet/board?warehouseId=${W}&q=${regNo}${rest}`,
            boss,
          ),
        );
      const availability = async (vehicleId: string) =>
        data<{ id: string; availability: string }[]>(
          await call(app, 'GET', `/wms/dispatch/vehicles?warehouseId=${W}`, boss),
        ).find((v) => v.id === vehicleId)?.availability;

      it('vehicle fleet fields (cold range checked); vehicle / driver availability; fleet board + summary (delayed)', async () => {
        const f = await fleet();
        expect(reason(await patchVehicle(f.vehicleId, { coldMinC: 8, coldMaxC: 2 }))).toBe('422');
        const set = await patchVehicle(f.vehicleId, {
          capacityM3: 18.5,
          coldCapacityKg: 800,
          coldMinC: 2,
          coldMaxC: 8,
          make: 'Tata',
          model: 'Ultra 1918',
          fuelType: 'DIESEL',
        });
        expect(set.statusCode, set.body).toBe(200);
        expect(data(set)).toMatchObject({
          capacityM3: 18.5,
          coldCapacityKg: 800,
          coldMinC: 2,
          coldMaxC: 8,
          make: 'Tata',
          model: 'Ultra 1918',
          fuelType: 'DIESEL',
        });
        // One side only: checked against the stored other side.
        expect(reason(await patchVehicle(f.vehicleId, { coldMaxC: 1 }))).toBe('422');

        const driver = async () =>
          data<{ id: string; availability: string; performanceScore: number | null }[]>(
            await call(app, 'GET', `/wms/dispatch/drivers?warehouseId=${W}`, boss),
          ).find((d) => d.id === f.driverId);
        expect(await availability(f.vehicleId)).toBe('AVAILABLE');
        expect(await driver()).toMatchObject({ availability: 'AVAILABLE', performanceScore: null });

        const s = await readyShipment(1);
        const t = created([await newTrip([s.shipmentId], f)]);
        expect(await availability(f.vehicleId)).toBe('ON_TRIP');
        expect((await driver())?.availability).toBe('ON_TRIP');
        expect(await board(f.regNo)).toEqual([
          expect.objectContaining({
            vehicleId: f.vehicleId,
            status: 'ASSIGNED',
            driver: expect.objectContaining({ id: f.driverId }) as unknown,
            trip: expect.objectContaining({ id: t }) as unknown,
          }),
        ]);
        expect(await board(f.regNo, '&status=AVAILABLE')).toEqual([]);
        // Departure time passed, still in the yard → DELAYED (board + summary).
        await db().wmsTrip.update({
          where: { id: t },
          data: { plannedDepartAt: new Date(Date.now() - 3_600_000) },
        });
        expect((await board(f.regNo))[0]?.status).toBe('DELAYED');
        const sum = data<{
          vehicles: number;
          vehiclesOnTrip: number;
          activeTrips: number;
          delayedTrips: number;
          utilisationPct: number | null;
        }>(await call(app, 'GET', `/wms/dispatch/fleet/summary?warehouseId=${W}`, boss));
        expect(sum.vehiclesOnTrip).toBeGreaterThanOrEqual(1);
        expect(sum.vehicles).toBeGreaterThanOrEqual(sum.vehiclesOnTrip);
        expect(sum.activeTrips).toBeGreaterThanOrEqual(1);
        expect(sum.delayedTrips).toBeGreaterThanOrEqual(1);
        expect(sum.utilisationPct).toBeGreaterThan(0);
        await db().wmsTrip.update({ where: { id: t }, data: { plannedDepartAt: null } });
      });

      it('load plan: over the van volume → OVER_VOLUME, confirm 409; fixed; confirm vs add-shipment race; stale → ASSIGNMENT_CHANGED', async () => {
        const s1 = await readyShipment(2);
        const s2 = await readyShipment(1);
        const s3 = await readyShipment(1);
        const f = await fleet();
        const t = created([await newTrip([s1.shipmentId], f)]);
        // Two bags of 100 × 50 × 40 cm = 0.4 m³ in a 0.3 m³ van.
        await db().wmsPackage.updateMany({
          where: { shipmentId: s1.shipmentId },
          data: { lengthCm: 100, widthCm: 50, heightCm: 40 },
        });
        expect((await patchVehicle(f.vehicleId, { capacityM3: 0.3 })).statusCode).toBe(200);
        interface Plan {
          volume: { m3: number | null; capacityM3: number | null; unsizedPackages: number };
          packages: { total: number; cold: number; ambient: number };
          issues: { code: string }[];
          canConfirm: boolean;
          assignmentVersion: number;
          confirmation: { current: boolean } | null;
        }
        const plan = async () => data<Plan>(await call(app, 'GET', trip(t, '/load-plan'), boss));
        const confirmPlan = (assignmentVersion: number) =>
          call(app, 'POST', trip(t, '/load-plan/confirm'), boss, { assignmentVersion });
        const p1 = await plan();
        expect(p1.volume).toMatchObject({ m3: 0.4, capacityM3: 0.3, unsizedPackages: 0 });
        expect(p1.packages).toEqual({ total: 2, cold: 0, ambient: 2 });
        expect(p1.issues.map((i) => i.code)).toEqual(['OVER_VOLUME']);
        expect(p1).toMatchObject({ canConfirm: false, confirmation: null });
        expect(reason(await confirmPlan(p1.assignmentVersion))).toBe('LOAD_PLAN_ISSUES');

        expect((await patchVehicle(f.vehicleId, { capacityM3: 10 })).statusCode).toBe(200);
        const p2 = await plan();
        expect(p2).toMatchObject({ issues: [], canConfirm: true });
        // Confirm while a shipment is added: whichever wins, no confirmation is current for the new load.
        const [c1, add] = await Promise.all([
          confirmPlan(p2.assignmentVersion),
          call(app, 'POST', trip(t, '/shipments'), boss, { shipmentIds: [s2.shipmentId] }),
        ]);
        expect(add.statusCode, add.body).toBe(200);
        expect(['OK', 'ASSIGNMENT_CHANGED']).toContain(reason(c1));
        const p3 = await plan();
        expect(p3.assignmentVersion).not.toBe(p2.assignmentVersion);
        expect(p3.confirmation?.current ?? false).toBe(false);
        // s2's bag has no size: counted apart, the volume stays from the sized ones.
        expect(p3.volume).toMatchObject({ m3: 0.4, unsizedPackages: 1 });
        expect(reason(await confirmPlan(p2.assignmentVersion))).toBe('ASSIGNMENT_CHANGED');
        const ok = await confirmPlan(p3.assignmentVersion);
        expect(ok.statusCode, ok.body).toBe(200);
        expect(data<Plan>(ok).confirmation?.current).toBe(true);
        expect(
          (await call(app, 'POST', trip(t, '/shipments'), boss, { shipmentIds: [s3.shipmentId] }))
            .statusCode,
        ).toBe(200);
        expect((await plan()).confirmation?.current).toBe(false);
      });

      it('stop order: reorder before departure (seq + event), bad / stale / x2 refused, fixed after departure; ETA still moves', async () => {
        const a = await readyShipment(1);
        const b = await readyShipment(1);
        const t = await stopsTrip([a.shipmentId, b.shipmentId]);
        const patchRoute = async (body: object, v?: number) =>
          call(app, 'PATCH', trip(t, '/route'), boss, {
            ...body,
            expectedVersion: v ?? (await tripVersion(t)),
          });
        const v0 = await tripVersion(t);
        const r = await patchRoute({ sequence: [1, 0] }, v0);
        expect(r.statusCode, r.body).toBe(200);
        expect(
          data<{ stops: { shipmentId: string | null }[] }>(r).stops.map((s) => s.shipmentId),
        ).toEqual([b.shipmentId, a.shipmentId]);
        const seq = await db().wmsTripShipment.findMany({
          where: { tripId: t },
          orderBy: { seq: 'asc' },
          select: { shipmentId: true },
        });
        expect(seq.map((x) => x.shipmentId)).toEqual([b.shipmentId, a.shipmentId]);
        const ev = (await outbox(app, 'dispatch.trip_changed.v1', W))
          .filter((e) => e.tripId === t)
          .at(-1);
        expect(ev).toMatchObject({
          changes: ['SHIPMENTS'],
          shipmentIds: [b.shipmentId, a.shipmentId],
        });
        expect(reason(await patchRoute({ sequence: [0, 0] }))).toBe('422');
        expect(reason(await patchRoute({ sequence: [0] }))).toBe('422');
        expect(reason(await patchRoute({ sequence: [0, 1] }, v0))).toBe('VERSION_CONFLICT');
        const v1 = await tripVersion(t);
        const two = await Promise.all([
          patchRoute({ sequence: [1, 0] }, v1),
          patchRoute({ sequence: [1, 0] }, v1),
        ]);
        expect(two.map(reason).sort()).toEqual(['OK', 'VERSION_CONFLICT']);

        await wizard(t);
        expect(reason(await patchRoute({ sequence: [1, 0] }))).toBe('TRIP_LOCKED');
        const eta = new Date(Date.now() + 2 * 3_600_000).toISOString();
        const e = await patchRoute({ etaAt: eta });
        expect(e.statusCode, e.body).toBe(200);
        expect(
          (await db().wmsTrip.findUniqueOrThrow({ where: { id: t } })).etaAt?.toISOString(),
        ).toBe(eta);
      });

      it('closure: outcome per stop; complete needs a note until the failed one has a decision; complete x2 → one', async () => {
        const good = await readyShipment(1);
        const bad = await readyShipment(1);
        const t = await stopsTrip([good.shipmentId, bad.shipmentId]);
        await wizard(t);
        const outcomes = async (): Promise<Record<string, string | null>> =>
          Object.fromEntries(
            data<{ stops: { shipmentId: string | null; outcome: string | null }[] }>(
              await call(app, 'GET', trip(t, '/route'), boss),
            ).stops.map((s) => [s.shipmentId ?? '', s.outcome] as const),
          );
        expect(await outcomes()).toEqual({
          [good.shipmentId]: 'PENDING',
          [bad.shipmentId]: 'PENDING',
        });
        const d = await call(app, 'POST', shipment(good.shipmentId, '/deliver-override'), ops, {
          reason: 'Customer phone switched off',
          receiverName: 'Farm manager',
        });
        expect(d.statusCode, d.body).toBe(200);
        expect(
          (await call(app, 'POST', shipment(bad.shipmentId, '/out-for-delivery'), ops)).statusCode,
        ).toBe(200);
        const fail = await call(app, 'POST', shipment(bad.shipmentId, '/delivery-failed'), ops, {
          reason: 'Farm gate locked',
        });
        expect(fail.statusCode, fail.body).toBe(200);
        expect(await outcomes()).toEqual({
          [good.shipmentId]: 'DELIVERED',
          [bad.shipmentId]: 'FAILED',
        });

        interface Closure {
          status: string;
          packages: Record<string, number>;
          shipments: Record<string, number>;
          balanced: boolean;
          needsNote: boolean;
          canClose: boolean;
          closureNote: string | null;
        }
        const closure = async () =>
          data<Closure>(await call(app, 'GET', trip(t, '/closure'), boss));
        const c1 = await closure();
        expect(c1.shipments).toEqual({
          loaded: 2,
          delivered: 1,
          failed: 1,
          returned: 0,
          pending: 0,
          difference: 1,
        });
        expect(c1.packages).toMatchObject({ loaded: 2, delivered: 1, failed: 1, difference: 1 });
        expect(c1).toMatchObject({ balanced: false, needsNote: true, canClose: true });
        const refused = await call(app, 'POST', trip(t, '/complete'), boss);
        expect(reason(refused)).toBe('CLOSURE_NOTE_REQUIRED');
        expect(errorOf(refused).details).toMatchObject({ shipments: { difference: 1 } });

        // A REATTEMPT decision (not by the reporter) → the failed one counts as returned → balanced.
        const [open] = data<{ id: string }[]>(
          await call(
            app,
            'GET',
            `/wms/fulfilment/exceptions?shipmentId=${bad.shipmentId}&type=DELIVERY&status=OPEN`,
            boss,
          ),
        );
        const ex = data<{ id: string; version: number }>(
          await call(app, 'GET', `/wms/fulfilment/exceptions/${open?.id ?? ''}`, boss),
        );
        const res = await call(app, 'POST', `/wms/fulfilment/exceptions/${ex.id}/resolve`, second, {
          action: 'REATTEMPT',
          params: {
            slotStart: new Date(Date.now() + 86_400_000).toISOString(),
            slotEnd: new Date(Date.now() + 86_400_000 + 4 * 3_600_000).toISOString(),
          },
          expectedVersion: ex.version,
        });
        expect(res.statusCode, res.body).toBe(200);
        const c2 = await closure();
        expect(c2.shipments).toMatchObject({ failed: 1, returned: 1, difference: 0 });
        expect(c2.balanced).toBe(true);
        const two = await Promise.all(
          [0, 1].map(() => call(app, 'POST', trip(t, '/complete'), boss, {})),
        );
        expect(two.map(reason).sort()).toEqual(['INVALID_STATE', 'OK']);
        expect(await closure()).toMatchObject({
          status: 'COMPLETED',
          canClose: false,
          closureNote: null,
        });
      });

      it('running costs: add (idempotent replay, key reuse 422), void x10 → one, DB refuses edits, running-cost totals', async () => {
        const s = await readyShipment(1);
        const f = await fleet();
        const t = created([await newTrip([s.shipmentId], f)]);
        const body = {
          items: [
            { type: 'FUEL', amountPaise: 450_000, note: 'Diesel 50 L' },
            { type: 'TOLL', amountPaise: 12_500 },
            { type: 'OTHER', amountPaise: 5_000, note: 'Parking' },
          ],
        };
        const key = idem();
        const r1 = await call(app, 'POST', trip(t, '/costs'), boss, body, key);
        expect(r1.statusCode, r1.body).toBe(201);
        const r2 = await call(app, 'POST', trip(t, '/costs'), boss, body, key);
        expect(r2.statusCode).toBe(201);
        expect(r2.headers['idempotent-replayed']).toBe('true');
        expect(
          reason(
            await call(
              app,
              'POST',
              trip(t, '/costs'),
              boss,
              { items: [{ type: 'FUEL', amountPaise: 1 }] },
              key,
            ),
          ),
        ).toBe('IDEMPOTENCY_KEY_REUSED');
        for (const amountPaise of [0, 1.5])
          expect(
            reason(
              await call(
                app,
                'POST',
                trip(t, '/costs'),
                boss,
                { items: [{ type: 'TOLL', amountPaise }] },
                idem(),
              ),
            ),
          ).toBe('422');
        const view = data<{
          totals: Record<string, number>;
          items: { id: string; type: string; status: string }[];
          stops: number;
        }>(r1);
        expect(view.totals).toEqual({
          FUEL: 450_000,
          TOLL: 12_500,
          MAINTENANCE: 0,
          OTHER: 5_000,
          totalPaise: 467_500,
        });
        expect(view.stops).toBe(1);
        expect(await db().wmsTripCost.count({ where: { tripId: t } })).toBe(3);

        const fuel = view.items.find((i) => i.type === 'FUEL')?.id ?? '';
        const toll = view.items.find((i) => i.type === 'TOLL')?.id ?? '';
        const voids = await Promise.all(
          Array.from({ length: 10 }, () =>
            call(app, 'POST', trip(t, `/costs/${fuel}/void`), boss, {
              reason: 'Entered twice by mistake',
            }),
          ),
        );
        expect(voids.map(reason).sort()).toEqual([...Array<string>(9).fill('ALREADY_VOID'), 'OK']);
        const after = data<{ totals: Record<string, number> }>(
          await call(app, 'GET', trip(t, '/costs'), boss),
        );
        expect(after.totals).toMatchObject({ FUEL: 0, totalPaise: 17_500 });
        // Immutable rows: no edit, no delete (the void is the only change).
        await expect(
          db().wmsTripCost.update({ where: { id: toll }, data: { amountPaise: 1n } }),
        ).rejects.toThrow();
        await expect(
          db().wmsTripCost.update({ where: { id: fuel }, data: { voidReason: 'Changed' } }),
        ).rejects.toThrow();
        await expect(db().wmsTripCost.delete({ where: { id: toll } })).rejects.toThrow();

        const rc = data<{
          totals: Record<string, number>;
          trips: number;
          byVehicle: { vehicleId: string | null; totalPaise: number; trips: number }[];
        }>(
          await call(
            app,
            'GET',
            `/wms/dispatch/fleet/running-cost?warehouseId=${W}&vehicleId=${f.vehicleId}`,
            boss,
          ),
        );
        expect(rc.totals).toEqual({
          FUEL: 0,
          TOLL: 12_500,
          MAINTENANCE: 0,
          OTHER: 5_000,
          totalPaise: 17_500,
        });
        expect(rc.trips).toBe(1);
        expect(rc.byVehicle).toEqual([
          expect.objectContaining({ vehicleId: f.vehicleId, totalPaise: 17_500, trips: 1 }),
        ]);
        const range = (q: string) =>
          call(app, 'GET', `/wms/dispatch/fleet/running-cost?warehouseId=${W}&${q}`, boss);
        expect(reason(await range('from=2026-12-10&to=2026-12-01'))).toBe('BAD_RANGE');
        expect(reason(await range('from=2025-01-01&to=2026-12-01'))).toBe('RANGE_TOO_LONG');
      });

      it('D-80 P8: vehicle type from the published rates, route-load hint, trip feed for logistics (tolls + other only)', async () => {
        const version = 990_000_000 + Math.floor(Math.random() * 1_000_000);
        await deliver(app, 'logistics.delivery_rates_published.v1', {
          version,
          publishedAt: new Date().toISOString(),
          rates: {
            version,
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
                maxGrams: 5_000_000,
                maxKm: null,
                coldCapable: true,
                isCourier: false,
                warehouseIds: null,
                minDrops: 3,
              },
            ],
            cards: [],
            courier: [],
            bulk: [],
            costs: [],
          },
        });
        try {
          const f = await fleet();
          const setType = async (vehicleTypeCode: string | null) => {
            const v = await db().wmsVehicle.findUniqueOrThrow({ where: { id: f.vehicleId } });
            return call(app, 'PATCH', `/wms/dispatch/vehicles/${f.vehicleId}`, boss, {
              expectedVersion: v.version,
              vehicleTypeCode,
            });
          };
          expect((await setType('NO_SUCH_TYPE')).statusCode).toBe(422);
          const set = await setType('SMALL_TRUCK');
          expect(set.statusCode, set.body).toBe(200);

          const since = new Date(Date.now() - 1_000).toISOString();
          const s = await readyShipment(1);
          const t = created([await newTrip([s.shipmentId], f)]);
          expect(
            data<{ routeLoad: unknown }>(await call(app, 'GET', trip(t), boss)).routeLoad,
          ).toEqual({ drops: 1, minDrops: 3, belowMinimum: true });

          const costs = await call(
            app,
            'POST',
            trip(t, '/costs'),
            boss,
            {
              items: [
                { type: 'FUEL', amountPaise: 450_000 },
                { type: 'TOLL', amountPaise: 12_500 },
                { type: 'OTHER', amountPaise: 5_000, note: 'Parking' },
              ],
            },
            idem(),
          );
          expect(costs.statusCode, costs.body).toBe(201);
          await wizard(t);
          const done = await call(app, 'POST', trip(t, '/complete'), boss, {
            closureNote: 'Boxes stay at the farm gate',
          });
          expect(done.statusCode, done.body).toBe(200);

          interface Unit {
            id: string;
            completedAt: string;
            vehicleTypeCode: string | null;
            expensePaise: number | null;
            shipments: { shipmentId: string; orderId: string; pinCode: string | null }[];
          }
          const feed = async (query: string) =>
            app.inject({
              method: 'GET',
              url: `/internal/wms/driver/costing?${query}`,
              headers: { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN },
            });
          const page = await feed(`kind=TRIP&since=${since}&limit=50`);
          expect(page.statusCode, page.body).toBe(200);
          const units = data<Unit[]>(page);
          const mine = units.filter((u) => u.id === t);
          expect(mine).toHaveLength(1);
          expect(mine[0]).toMatchObject({
            vehicleTypeCode: 'SMALL_TRUCK',
            expensePaise: 17_500,
            shipments: [{ shipmentId: s.shipmentId, pinCode: PIN }],
          });
          // Keyset: nothing repeats after the last trip read.
          const last = units.at(-1);
          const next = await feed(
            `kind=TRIP&since=${since}&afterAt=${last?.completedAt ?? ''}&afterId=${last?.id ?? ''}`,
          );
          expect(data<Unit[]>(next).map((u) => u.id)).not.toContain(t);
          const courier = await feed(`kind=COURIER&since=${since}`);
          expect(courier.statusCode, courier.body).toBe(200);
          expect((await feed(`kind=TRIP&since=${since}&afterId=${t}`)).statusCode).toBe(422);
          expect(
            (
              await app.inject({
                method: 'GET',
                url: `/internal/wms/driver/costing?kind=TRIP&since=${since}`,
              })
            ).statusCode,
          ).toBe(401);
        } finally {
          await db().wmsDeliveryRates.deleteMany({ where: { version } });
        }
      });

      it('maintenance: schedule (past 422), refused on a trip, start x10 → one, parked vehicle, one at a time, complete → ACTIVE; alert, reminder, cancel', async () => {
        const f = await fleet();
        interface Svc {
          id: string;
          serviceNo: string;
          status: string;
          version: number;
          dueDate: string;
          overdue: boolean;
          costPaise: number | null;
        }
        const schedule = (dueDate: string, type = 'SERVICE') =>
          call(
            app,
            'POST',
            `/wms/dispatch/vehicles/${f.vehicleId}/maintenance`,
            boss,
            { type, dueDate, note: '20,000 km service' },
            idem(),
          );
        const act = (id: string, verb: 'start' | 'complete' | 'cancel', body: object) =>
          call(app, 'POST', `/wms/dispatch/maintenance/${id}/${verb}`, boss, body);
        expect(reason(await schedule(istDay(-1)))).toBe('422');
        const r1 = await schedule(istDay(2));
        expect(r1.statusCode, r1.body).toBe(201);
        const s1 = data<Svc>(r1);
        expect(s1).toMatchObject({ status: 'SCHEDULED', dueDate: istDay(2), overdue: false });
        expect(s1.serviceNo).toMatch(/^SRV-\d{4}-\d+$/);

        // On a trip: refused. The trip is cancelled → the start goes through once (x10).
        const sh = await readyShipment(1);
        const t = created([await newTrip([sh.shipmentId], f)]);
        expect(reason(await act(s1.id, 'start', { expectedVersion: s1.version }))).toBe(
          'VEHICLE_ON_TRIP',
        );
        expect(
          (await call(app, 'POST', trip(t, '/cancel'), boss, { reason: 'Vehicle due for service' }))
            .statusCode,
        ).toBe(200);
        const starts = await Promise.all(
          Array.from({ length: 10 }, () => act(s1.id, 'start', { expectedVersion: s1.version })),
        );
        expect(starts.map(reason).sort()).toEqual([
          'OK',
          ...Array<string>(9).fill('VERSION_CONFLICT'),
        ]);
        const started = data<Svc>(starts.find((x) => x.statusCode === 200) as never);
        expect(started.status).toBe('IN_PROGRESS');
        expect((await vehicleRow(f.vehicleId)).status).toBe('MAINTENANCE');
        expect(reason(await newTrip([sh.shipmentId], f))).toBe('VEHICLE_NOT_ACTIVE');
        expect(await availability(f.vehicleId)).toBe('IN_SERVICE');
        expect((await board(f.regNo))[0]?.status).toBe('IN_SERVICE');
        // One service at a time per vehicle.
        const s2 = data<Svc>(await schedule(istDay(1), 'INSPECTION'));
        expect(reason(await act(s2.id, 'start', { expectedVersion: s2.version }))).toBe(
          'ALREADY_IN_SERVICE',
        );
        const done = await act(started.id, 'complete', {
          expectedVersion: started.version,
          costPaise: 1_250_000,
          note: 'Oil and filters',
        });
        expect(done.statusCode, done.body).toBe(200);
        expect(data<Svc>(done)).toMatchObject({ status: 'DONE', costPaise: 1_250_000 });
        expect((await vehicleRow(f.vehicleId)).status).toBe('ACTIVE');
        expect(
          reason(
            await act(started.id, 'cancel', {
              reason: 'Plan changed',
              expectedVersion: started.version + 1,
            }),
          ),
        ).toBe('INVALID_STATE');

        // MAINTENANCE_DUE: due tomorrow → MEDIUM; moved into the past → HIGH (the SOON one resolves).
        const dash = app.diContainer.resolve('dashboardAlerts');
        const alerts = async () =>
          (
            await db().wmsAlert.findMany({
              where: { dedupeKey: { startsWith: `MAINTENANCE_DUE:${s2.id}` } },
              orderBy: { raisedAt: 'asc' },
            })
          ).map((a) => `${a.severity}:${a.status}`);
        await dash.sweep();
        expect(await alerts()).toEqual(['MEDIUM:OPEN']);
        await db().wmsVehicleService.update({
          where: { id: s2.id },
          data: { dueDate: new Date(`${istDay(-1)}T00:00:00.000Z`) },
        });
        await dash.sweep();
        expect(await alerts()).toEqual(['MEDIUM:RESOLVED', 'HIGH:OPEN']);

        const page = (cursor = '') =>
          call(
            app,
            'GET',
            `/wms/dispatch/maintenance?warehouseId=${W}&vehicleId=${f.vehicleId}&limit=1${cursor}`,
            boss,
          );
        const p1 = await page();
        const next = p1.json<{ meta: { nextCursor: string | null } }>().meta.nextCursor;
        expect(next).not.toBeNull();
        const p2 = data<Svc[]>(await page(`&cursor=${next ?? ''}`));
        expect([...data<Svc[]>(p1), ...p2].map((x) => x.id).sort()).toEqual([s1.id, s2.id].sort());
        const vm = data<{
          nextServiceDue: string | null;
          inServiceNo: string | null;
          onTripNo: string | null;
          services: Svc[];
        }>(await call(app, 'GET', `/wms/dispatch/vehicles/${f.vehicleId}/maintenance`, boss));
        expect(vm).toMatchObject({ nextServiceDue: istDay(-1), inServiceNo: null, onTripNo: null });
        expect(vm.services.find((x) => x.id === s2.id)).toMatchObject({
          status: 'SCHEDULED',
          overdue: true,
        });

        const fleetSvc = app.diContainer.resolve('dispatchFleet');
        expect(await fleetSvc.remindDue(s2.id, istDay(5))).toBe('SKIPPED');
        expect(await fleetSvc.remindDue(s2.id, istDay(-1))).toBe('SENT');
        const notices = (await outbox(app, 'warehouse.user_notice.v1', W)).filter(
          (n) => n.kind === 'MAINTENANCE_DUE' && n.refNo === s2.serviceNo,
        );
        expect(notices).toHaveLength(1);
        const cancel = await act(s2.id, 'cancel', {
          reason: 'Inspection moved to next month',
          expectedVersion: s2.version,
        });
        expect(cancel.statusCode, cancel.body).toBe(200);
        expect(await fleetSvc.remindDue(s2.id, istDay(-1))).toBe('SKIPPED');
        await dash.sweep();
        expect((await alerts()).every((a) => a.endsWith(':RESOLVED'))).toBe(true);
      });

      it('race: service start vs a new trip on the same vehicle → exactly one wins', async () => {
        const f = await fleet();
        const svc = data<{ id: string; version: number }>(
          await call(
            app,
            'POST',
            `/wms/dispatch/vehicles/${f.vehicleId}/maintenance`,
            boss,
            { type: 'REPAIR', dueDate: istDay(0) },
            idem(),
          ),
        );
        const sh = await readyShipment(1);
        const [st, tr] = await Promise.all([
          call(app, 'POST', `/wms/dispatch/maintenance/${svc.id}/start`, boss, {
            expectedVersion: svc.version,
          }),
          newTrip([sh.shipmentId], f),
        ]);
        const outcome = [reason(st), reason(tr)];
        expect([
          ['OK', 'VEHICLE_NOT_ACTIVE'],
          ['VEHICLE_ON_TRIP', 'OK'],
        ]).toContainEqual(outcome);
        expect((await vehicleRow(f.vehicleId)).status).toBe(
          outcome[0] === 'OK' ? 'MAINTENANCE' : 'ACTIVE',
        );
      });
    });
  });
});
