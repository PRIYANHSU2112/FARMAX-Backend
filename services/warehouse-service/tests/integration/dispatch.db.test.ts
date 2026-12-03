import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import {
  DB_URL,
  INTERNAL_TOKEN,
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
      '/wms/stock/receipts',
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

    const done = await call(app, 'POST', `/wms/dispatch/trips/${t.id}/complete`, admin);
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

    // 3. Issued → departs; the invoice billed exactly the packed lines (shared hash vector).
    orderService.invoiceAnswer = null;
    const ok = await depart();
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
      '/wms/stock/receipts',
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
      '/wms/stock/receipts',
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
      '/wms/stock/receipts',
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
      '/wms/stock/receipts',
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
      '/wms/stock/receipts',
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
});
