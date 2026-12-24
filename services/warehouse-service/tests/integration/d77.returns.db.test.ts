import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DB_URL,
  INTERNAL_TOKEN,
  buildTestApp,
  call,
  customer,
  data,
  deliver,
  errorOf,
  inventoryCutover,
  outbox,
  productFacts,
  randomCode,
  staff,
} from './harness.js';

/**
 * D-77 W17 warehouse side: approved return → pickup → receive (batch / qty checks, race) → grade →
 * disposition (restock rules, hold from RETURNED) → CLOSED; RTO born from return-to-warehouse.
 */
let app: FastifyInstance;
const ALL = [
  'warehouse.view',
  'warehouse.create',
  'warehouse.configure',
  'inventory.view',
  'inventory.receive',
  'inventory.pick',
  'inventory.quarantine_release',
  'quality.view',
  'quality.hold_create',
  'quality.hold_release',
  'fulfilment.view',
  'fulfilment.manage',
  'logistics.fleet_manage',
  'logistics.dispatch_assign',
  'logistics.consignment_view',
  'logistics.delivery_confirm',
  'returns.view',
  'returns.manage',
];
const admin = staff(ALL);
const A = randomUUID();
const TAG = randomUUID().slice(0, 4).toUpperCase();
const PIN = '534009';
let W = '';
let bins: string[] = [];
let vehicleId = '';
let driverId = '';
let local = '';

interface Ret {
  id: string;
  type: string;
  status: string;
  version: number;
  lines: { orderLineNo: number; qty: number; receivedQty: number; acceptedQty: number }[];
  units: {
    id: string;
    batchId: string;
    qty: number;
    grade: string | null;
    disposition: string | null;
    dispositionRef: string | null;
  }[];
}

const db = () => app.diContainer.resolve('db');
const summary = () =>
  db().wmsStockSummary.findUnique({
    where: { warehouseId_variantId: { warehouseId: W, variantId: A } },
  });
const get = async (id: string) => data<Ret>(await call(app, 'GET', `/wms/returns/${id}`, admin));
const post = (id: string, step: string, body: object, user = admin) =>
  call(app, 'POST', `/wms/returns/${id}/${step}`, user, body);

const pod = (uploaderId: string) => {
  const body = Buffer.from(
    JSON.stringify({
      purpose: 'wms_document',
      key: `test/wms/${randomCode('pod')}.jpg`,
      uploaderId,
      kind: 'image',
      mime: 'image/jpeg',
      size: 4096,
      fileName: 'pod.jpg',
      scanStatus: 'CLEAN',
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
  ).toString('base64url');
  return `${body}.${createHmac('sha256', INTERNAL_TOKEN).update(body).digest('base64url')}`;
};

/** order → picked, packed, staged → trip departed (as delivery.db.test). */
const dispatched = async (qty: number, buyer: string) => {
  const orderId = randomUUID();
  const orderNo = `ORD-26-${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
  const reservationId = randomUUID();
  await deliver(app, 'order.placed.v1', {
    orderId,
    orderNo,
    userId: buyer,
    farmId: randomUUID(),
    grandTotal: '500.00',
    paymentDueAt: new Date().toISOString(),
    shipTo: { name: 'Buyer', district: 'Eluru', pinCode: PIN },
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
  await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/allocations`, admin, {});
  await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/tasks`, admin, {
    assigneeUserId: admin,
  });
  await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pick`, admin, {});
  await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pick/complete`, admin);
  await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pack`, admin, {
    packages: [{ packageType: 'BAG', count: qty }],
  });
  await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/qc`, admin, {
    checks: ['qty_match', 'batch_match', 'packaging', 'labels'].map((key) => ({
      key,
      passed: true,
    })),
  });
  await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/stage`, admin, {});
  const trip = data<{ id: string }>(
    await call(app, 'POST', '/wms/dispatch/trips', admin, {
      warehouseId: W,
      shipmentIds: [sid],
      vehicleId,
      driverId,
    }),
  );
  await db().wmsTrip.update({ where: { id: trip.id }, data: { flowVersion: 0 } });
  const dep = await call(app, 'POST', `/wms/dispatch/trips/${trip.id}/depart`, admin, {});
  expect(dep.statusCode, dep.body).toBe(200);
  await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/out-for-delivery`, admin);
  return { orderId, orderNo, shipmentId: sid, tripId: trip.id };
};

describe.skipIf(DB_URL === undefined)('D-77 W17 returns (warehouse side)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await db().wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    await db().wmsShelfLifeRule.deleteMany({});
    inventoryCutover.mode = 'WMS';
    productFacts.set(A, {
      variantId: A,
      productId: randomUUID(),
      sku: `RX-${A.slice(0, 4)}`,
      barcode: null,
      productName: 'Layer Mash 50 kg',
      variantName: 'Layer Mash 50 kg',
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
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', admin, {
        code: randomCode('rx'),
        name: 'IT Returns Depot',
        type: 'DEPOT',
        addressLine: 'Road 1',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: PIN,
        temperatureClasses: ['AMB'],
      }),
    ).id;
    const zone = data<{ id: string }>(
      await call(app, 'POST', `/admin/warehouses/${W}/zones`, admin, {
        code: 'A',
        name: 'Feed',
        temperatureClass: 'AMB',
      }),
    );
    await call(app, 'POST', `/admin/warehouses/${W}/zones/${zone.id}/racks`, admin, {
      maxWeightKg: 9000,
      volumeM3: 30,
      generateBins: { count: 2, maxWeightKg: 3000, volumeM3: 10 },
    });
    bins = data<{ id: string }[]>(
      await call(app, 'GET', `/admin/warehouses/${W}/bins?limit=10`, admin),
    ).map((x) => x.id);
    const r = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      admin,
      {
        warehouseId: W,
        lines: [
          { variantId: A, batchNo: `R1-${TAG}`, expiryDate: '2027-09-01', qty: 40, binId: bins[0] },
        ],
      },
      { 'idempotency-key': randomUUID() },
    );
    for (const l of data<{ lines: { batchId: string }[] }>(r).lines)
      await call(app, 'POST', '/wms/stock/quality/release', admin, {
        warehouseId: W,
        batchId: l.batchId,
      });
    vehicleId = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/vehicles', admin, {
        regNo: `AP39${TAG}`,
        warehouseId: W,
        vehicleClass: 'TRUCK',
        capacityKg: 5000,
      }),
    ).id;
    driverId = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/drivers', admin, {
        name: 'Ravi',
        phone: '+919777766611',
        warehouseId: W,
      }),
    ).id;
    // Warehouse-scoped staff: everything to process returns, but no GLOBAL quarantine release.
    local = staff([], {
      [W]: [
        'returns.view',
        'returns.manage',
        'inventory.receive',
        'quality.hold_release',
        'quality.hold_create',
      ],
    });
  });

  afterAll(async () => {
    await db().wmsWarehouse.update({ where: { id: W }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('customer return: idempotent arrival, pickup, receive checks + race ×10, grade, restock rules, hold from RETURNED', async () => {
    const buyer = customer();
    const d = await dispatched(4, buyer);
    const otp =
      data<{ deliveryOtp: string | null }[]>(
        await call(app, 'GET', `/shipments?orderId=${d.orderId}`, buyer),
      )[0]?.deliveryOtp ?? '';
    const ok = await call(app, 'POST', `/wms/fulfilment/shipments/${d.shipmentId}/deliver`, admin, {
      otp,
      receiverName: 'Buyer',
      podReceipts: [pod(admin)],
    });
    expect(ok.statusCode, ok.body).toBe(200);
    await call(app, 'POST', `/wms/dispatch/trips/${d.tripId}/complete`, admin, {
      closureNote: 'Closed by the returns test',
    });
    const [lot] = await db().wmsLotAllocation.findMany({
      where: { shipmentId: d.shipmentId, status: 'ISSUED' },
    });
    const batchId = lot?.batchId ?? '';

    const orderReturnId = randomUUID();
    const approved = {
      returnId: orderReturnId,
      returnNo: 'RET-26-0000901',
      orderId: d.orderId,
      orderNo: d.orderNo,
      shipmentId: d.shipmentId,
      biological: true,
      lines: [{ orderLineNo: 1, variantId: A, qty: 3 }],
      approvedAt: new Date().toISOString(),
    };
    await deliver(app, 'order.return_approved.v1', approved);
    await deliver(app, 'order.return_approved.v1', approved);
    const rows = await db().wmsReturn.findMany({ where: { orderReturnId } });
    expect(rows).toHaveLength(1);
    const id = rows[0]?.id ?? '';
    const listed = data<{ id: string }[]>(
      await call(
        app,
        'GET',
        `/wms/returns?warehouseId=${W}&status=EXPECTED,PICKUP_SCHEDULED`,
        admin,
      ),
    );
    expect(listed.map((x) => x.id)).toContain(id);
    // D-78 C51 / N18 / N19
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const row = data<
      {
        id: string;
        productSummary: string | null;
        valuePaise: number | null;
        refund: null;
        reason: string | null;
      }[]
    >(
      await call(app, 'GET', `/wms/returns?warehouseId=${W}&from=${today}&to=${today}`, admin),
    ).find((x) => x.id === id);
    expect(row).toMatchObject({ refund: null, reason: null });
    expect(row?.productSummary).toBeTruthy();
    expect(
      data<unknown[]>(
        await call(
          app,
          'GET',
          `/wms/returns?warehouseId=${W}&from=2020-01-01&to=2020-01-02`,
          admin,
        ),
      ),
    ).toHaveLength(0);
    const rk = data<{ total: number; refundCreditPaise: null; delta: { basis: string } }>(
      await call(app, 'GET', `/wms/returns/kpis?warehouseId=${W}`, admin),
    );
    expect(rk.total).toBeGreaterThanOrEqual(1);
    expect(rk).toMatchObject({ refundCreditPaise: null, delta: { basis: 'PREVIOUS_PERIOD' } });
    const ra = data<{ trend: unknown[]; reasons: { reason: string }[]; flow: unknown[] }>(
      await call(app, 'GET', `/wms/returns/analytics?warehouseId=${W}`, admin),
    );
    expect(ra.reasons.map((x) => x.reason)).toContain('CUSTOMER_RETURN');
    expect(ra.flow).toHaveLength(5);

    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const badDriver = await post(id, 'pickup', {
      expectedVersion: 0,
      pickupDate: tomorrow,
      driverId: randomUUID(),
    });
    expect(badDriver.statusCode).toBe(422);
    let r = data<Ret>(
      await post(id, 'pickup', { expectedVersion: 0, pickupDate: tomorrow, driverId, vehicleId }),
    );
    expect(r.status).toBe('PICKUP_SCHEDULED');
    r = data<Ret>(
      await post(id, 'pickup-failed', { expectedVersion: r.version, reason: 'Farm gate locked' }),
    );
    expect(r.status).toBe('EXPECTED');
    r = data<Ret>(
      await post(id, 'pickup', {
        expectedVersion: r.version,
        pickupDate: tomorrow,
        driverId,
        vehicleId,
      }),
    );
    r = data<Ret>(await post(id, 'picked-up', { expectedVersion: r.version }));
    expect(r.status).toBe('PICKED_UP');

    const wrong = await post(id, 'receive', {
      expectedVersion: r.version,
      lines: [
        { orderLineNo: 1, batchId: randomUUID(), qty: 1, condition: 'INTACT', binId: bins[1] },
      ],
    });
    expect(errorOf(wrong).details?.reason).toBe('WRONG_BATCH');
    const over = await post(id, 'receive', {
      expectedVersion: r.version,
      lines: [{ orderLineNo: 1, batchId, qty: 4, condition: 'INTACT', binId: bins[1] }],
    });
    expect(errorOf(over).details?.reason).toBe('OVER_RECEIPT');

    const before = await summary();
    const body = {
      expectedVersion: r.version,
      lines: [
        { orderLineNo: 1, batchId, qty: 2, condition: 'INTACT', binId: bins[1] },
        { orderLineNo: 1, batchId, qty: 1, condition: 'DAMAGED', binId: bins[1] },
      ],
    };
    const all = await Promise.all(Array.from({ length: 10 }, () => post(id, 'receive', body)));
    expect(all.filter((x) => x.statusCode === 200)).toHaveLength(1);
    for (const x of all.filter((y) => y.statusCode !== 200)) expect(x.statusCode).toBe(409);
    expect(((await summary())?.returned ?? 0) - (before?.returned ?? 0)).toBe(3);
    r = await get(id);
    expect(r).toMatchObject({ status: 'RECEIVED', lines: [{ receivedQty: 3 }] });
    const [good, broken] = r.units;
    if (good === undefined || broken === undefined) throw new Error('units missing');

    const noChain = await post(id, 'inspect', {
      expectedVersion: r.version,
      units: [
        { unitId: good.id, grade: 'RESELLABLE' },
        { unitId: broken.id, grade: 'NOT_ELIGIBLE' },
      ],
    });
    expect(noChain.statusCode).toBe(422);
    r = data<Ret>(
      await post(id, 'inspect', {
        expectedVersion: r.version,
        units: [
          { unitId: good.id, grade: 'RESELLABLE', coldChainIntact: true },
          {
            unitId: broken.id,
            grade: 'NOT_ELIGIBLE',
            coldChainIntact: true,
            note: 'Bag torn by the buyer',
          },
        ],
      }),
    );
    expect(r).toMatchObject({ status: 'INSPECTED', lines: [{ acceptedQty: 2 }] });

    const notGood = await post(id, 'disposition', {
      expectedVersion: r.version,
      units: [{ unitId: broken.id, action: 'RESTOCK', note: 'Looks fine' }],
    });
    expect(errorOf(notGood).details?.reason).toBe('NOT_RESELLABLE');
    const scoped = await post(
      id,
      'disposition',
      {
        expectedVersion: r.version,
        units: [{ unitId: good.id, action: 'RESTOCK', note: 'Sealed, logger fine' }],
      },
      local,
    );
    expect(scoped.statusCode).toBe(403);
    expect(errorOf(scoped).details?.reason).toBe('SUPER_ADMIN_ONLY');
    // D-84: not eligible = the customer's own fault, the sale stands; the vendor cannot get it back.
    const toVendor = await post(id, 'disposition', {
      expectedVersion: r.version,
      units: [{ unitId: broken.id, action: 'RTV', note: 'Torn bag back to the vendor' }],
    });
    expect(errorOf(toVendor).details?.reason).toBe('NOT_ELIGIBLE_TO_VENDOR');

    const mid = await summary();
    r = data<Ret>(
      await post(id, 'disposition', {
        expectedVersion: r.version,
        units: [
          { unitId: good.id, action: 'RESTOCK', note: 'Sealed, logger fine' },
          { unitId: broken.id, action: 'HOLD', note: 'Torn bag, to be destroyed' },
        ],
      }),
    );
    expect(r.status).toBe('CLOSED');
    const end = await summary();
    expect((end?.available ?? 0) - (mid?.available ?? 0)).toBe(2);
    expect((end?.quarantined ?? 0) - (mid?.quarantined ?? 0)).toBe(1);
    expect((end?.returned ?? 0) - (mid?.returned ?? 0)).toBe(-3);
    const hold = await db().wmsQualityHold.findUnique({
      where: { id: r.units[1]?.dispositionRef ?? '' },
    });
    expect(hold).toMatchObject({ source: 'RETURN', sourceRef: id, qty: 1, status: 'ACTIVE' });

    const snaps = (await outbox(app, 'warehouse.return_updated.v1', W)).filter(
      (e) => e.returnId === id,
    );
    expect(snaps.map((e) => e.version)).toEqual([...snaps.keys()]);
    expect(snaps.at(-1)).toMatchObject({
      status: 'CLOSED',
      orderReturnId,
      lines: [{ receivedQty: 3, acceptedQty: 2 }],
    });
  });

  it('RTO: return-to-warehouse creates one RECEIVED return on the issued positions; cancel only before pickup', async () => {
    const d = await dispatched(3, customer());
    await call(app, 'POST', `/wms/fulfilment/shipments/${d.shipmentId}/delivery-failed`, admin, {
      reason: 'Farm gate locked',
    });
    const back = await call(
      app,
      'POST',
      `/wms/fulfilment/shipments/${d.shipmentId}/return-to-warehouse`,
      admin,
      {
        reason: 'Returned after failed attempt',
        buyerFault: false,
      },
    );
    expect(back.statusCode, back.body).toBe(200);
    const [rto] = await db().wmsReturn.findMany({ where: { shipmentId: d.shipmentId } });
    expect(rto).toMatchObject({
      type: 'RTO',
      status: 'RECEIVED',
      sourceKey: `rto:${d.shipmentId}`,
      buyerFault: false,
    });
    const id = rto?.id ?? '';
    let r = await get(id);
    expect(r.lines).toMatchObject([{ orderLineNo: 1, qty: 3, receivedQty: 3 }]);
    const snap = (await outbox(app, 'warehouse.return_updated.v1', W)).find(
      (e) => e.returnId === id,
    );
    expect(snap).toMatchObject({
      type: 'RTO',
      orderReturnId: null,
      status: 'RECEIVED',
      version: 0,
    });
    const noPickup = await post(id, 'pickup', {
      expectedVersion: r.version,
      pickupDate: '2026-12-31',
    });
    expect(errorOf(noPickup).details?.reason).toBe('INVALID_STATE');

    r = data<Ret>(
      await post(id, 'inspect', {
        expectedVersion: r.version,
        units: r.units.map((u) => ({ unitId: u.id, grade: 'RESELLABLE' })),
      }),
    );
    const before = await summary();
    r = data<Ret>(
      await post(
        id,
        'disposition',
        {
          expectedVersion: r.version,
          units: r.units.map((u) => ({
            unitId: u.id,
            action: 'RESTOCK',
            note: 'Unopened, back to stock',
          })),
        },
        local,
      ),
    );
    expect(r.status).toBe('CLOSED');
    expect(((await summary())?.available ?? 0) - (before?.available ?? 0)).toBe(3);

    // A second approved return of another order is cancelled before pickup; then no more steps.
    const other = { ...d, orderReturnId: randomUUID() };
    await deliver(app, 'order.return_approved.v1', {
      returnId: other.orderReturnId,
      returnNo: 'RET-26-0000902',
      orderId: d.orderId,
      orderNo: d.orderNo,
      shipmentId: d.shipmentId,
      biological: false,
      lines: [{ orderLineNo: 1, variantId: A, qty: 1 }],
      approvedAt: new Date().toISOString(),
    });
    const [c] = await db().wmsReturn.findMany({ where: { orderReturnId: other.orderReturnId } });
    const cancelled = data<Ret>(
      await post(c?.id ?? '', 'cancel', { expectedVersion: 0, reason: 'Customer kept the goods' }),
    );
    expect(cancelled.status).toBe('CANCELLED');
    const late = await post(c?.id ?? '', 'picked-up', { expectedVersion: cancelled.version });
    expect(errorOf(late).details?.reason).toBe('INVALID_STATE');
  });
});
