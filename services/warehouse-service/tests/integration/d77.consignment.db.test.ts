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
 * D-77 W19 vendor stock: ownership rule versions (SoD, approve race, supersede, mirror), title
 * events at the rule's trigger (replay-safe), reversal once a returned unit is back in stock, LOSS
 * once per source key, SOR return window job (hold + RTV once), dates kept on re-receipt.
 */
let app: FastifyInstance;
const ALL = [
  'warehouse.view',
  'warehouse.create',
  'warehouse.configure',
  'inventory.view',
  'inventory.receive',
  'inventory.pick',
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
  'vendors.view',
  'vendors.manage',
];
const admin = staff(ALL);
const checker = staff(['vendors.view', 'vendors.approve']);
const both = staff(['vendors.view', 'vendors.manage', 'vendors.approve']);
const A = randomUUID();
const TAG = randomUUID().slice(0, 4).toUpperCase();
const PIN = '534011';
let W = '';
let bins: string[] = [];
let vehicleId = '';
let driverId = '';
let vendorId = '';

interface Rule {
  id: string;
  ruleNo: string;
  status: string;
  version: number;
  titleTrigger: string;
}
interface Title {
  id: string;
  kind: string;
  sourceType: string;
  qty: number;
  reversesId: string | null;
  refNo: string;
}

const db = () => app.diContainer.resolve('db');
/** Title events carry no warehouse id: match the outbox on the event id. */
const emitted = async (type: string, titleEventId: string | undefined) =>
  (await db().outboxEvent.findMany({ where: { type }, select: { payload: true } })).filter(
    (r) => (r.payload as { data: { titleEventId?: string } }).data.titleEventId === titleEventId,
  ).length;
const titles = (shipmentId: string) =>
  db().wmsTitleEvent.findMany({
    where: { shipmentId },
    orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
  });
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

/** A rule taken to ACTIVE: create (maker) → submit → approve (checker). */
const activeRule = async (titleTrigger: string) => {
  const created = await call(app, 'POST', '/wms/vendors/ownership-rules', admin, {
    vendorId,
    variantId: A,
    model: 'SOR',
    titleTrigger,
    returnWindowDays: 180,
  });
  expect(created.statusCode, created.body).toBe(201);
  let r = data<Rule>(created);
  r = data<Rule>(
    await call(app, 'POST', `/wms/vendors/ownership-rules/${r.id}/submit`, admin, {
      expectedVersion: r.version,
    }),
  );
  const ok = await call(
    app,
    'POST',
    `/admin/wms/vendors/ownership-rules/${r.id}/approve`,
    checker,
    { expectedVersion: r.version },
  );
  expect(ok.statusCode, ok.body).toBe(200);
  return data<Rule>(ok);
};

/** order → picked, packed, staged → trip departed (as the returns test). */
const dispatched = async (
  qty: number,
  buyer: string,
  offers?: { memberDiscount: string; vendorDiscounts: Record<string, string> },
) => {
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
  if (offers !== undefined)
    expect(
      (
        await db().wmsFulfilmentOrderLine.updateMany({
          where: { orderId },
          data: { qty, ...offers },
        })
      ).count,
    ).toBe(1);
  const dep = await call(app, 'POST', `/wms/dispatch/trips/${trip.id}/depart`, admin, {});
  expect(dep.statusCode, dep.body).toBe(200);
  await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/out-for-delivery`, admin);
  return { orderId, orderNo, shipmentId: sid, tripId: trip.id };
};

const receive = async (batchNo: string, qty: number, binId: string) => {
  const r = await call(
    app,
    'POST',
    '/admin/wms/stock/receipts',
    admin,
    {
      warehouseId: W,
      vendorId,
      lines: [
        { variantId: A, batchNo, expiryDate: '2027-09-01', qty, binId, ownerType: 'SOR', vendorId },
      ],
    },
    { 'idempotency-key': randomUUID() },
  );
  expect(r.statusCode, r.body).toBe(201);
  const [l] = data<{ lines: { batchId: string }[] }>(r).lines;
  const rel = await call(app, 'POST', '/wms/stock/quality/release', admin, {
    warehouseId: W,
    batchId: l?.batchId ?? '',
  });
  expect(rel.statusCode, rel.body).toBe(200);
  return l?.batchId ?? '';
};

/** Every unit of a received return is good and goes back to the vendor's stock. */
const restock = async (returnId: string) => {
  let r = data<{ version: number; units: { id: string }[] }>(
    await call(app, 'GET', `/wms/returns/${returnId}`, admin),
  );
  for (const [step, unit] of [
    ['inspect', { grade: 'RESELLABLE' }],
    ['disposition', { action: 'RESTOCK', note: 'Sealed, back to stock' }],
  ] as const) {
    const res = await call(app, 'POST', `/wms/returns/${returnId}/${step}`, admin, {
      expectedVersion: r.version,
      units: r.units.map((u) => ({ unitId: u.id, ...unit })),
    });
    expect(res.statusCode, res.body).toBe(200);
    r = data(res);
  }
};

describe.skipIf(DB_URL === undefined)('D-77 W19 consignment (Postgres)', () => {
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
      sku: `CS-${A.slice(0, 4)}`,
      barcode: null,
      productName: 'Grower Mash 50 kg',
      variantName: 'Grower Mash 50 kg',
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
        code: randomCode('cs'),
        name: 'IT Consignment Depot',
        type: 'DEPOT',
        addressLine: 'Road 7',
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
    vendorId = data<{ id: string }>(
      await call(app, 'POST', '/admin/wms/vendors', admin, {
        code: randomCode('V').slice(0, 20),
        name: 'Grower Feeds Co',
        defaultOwnership: 'SOR',
      }),
    ).id;
    await receive(`S1-${TAG}`, 40, bins[0] ?? '');
    await db().wmsVariantProjection.update({ where: { variantId: A }, data: { mrp: '900.00' } });
    vehicleId = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/vehicles', admin, {
        regNo: `AP40${TAG}`,
        warehouseId: W,
        vehicleClass: 'TRUCK',
        capacityKg: 5000,
      }),
    ).id;
    driverId = data<{ id: string }>(
      await call(app, 'POST', '/wms/dispatch/drivers', admin, {
        name: 'Suresh',
        phone: '+919777766622',
        warehouseId: W,
      }),
    ).id;
  });

  afterAll(async () => {
    await db().wmsWarehouse.update({ where: { id: W }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('rule versions: one open draft, maker ≠ checker, approve ×10 → one, supersede + receipt default mirrored', async () => {
    const created = await call(app, 'POST', '/wms/vendors/ownership-rules', both, {
      vendorId,
      variantId: A,
      model: 'JIT',
    });
    expect(created.statusCode, created.body).toBe(201);
    let r = data<Rule>(created);
    expect(r).toMatchObject({ status: 'DRAFT', titleTrigger: 'FULFILMENT' });
    const twice = await call(app, 'POST', '/wms/vendors/ownership-rules', admin, {
      vendorId,
      variantId: A,
      model: 'SOR',
    });
    expect(errorOf(twice).details?.reason).toBe('DRAFT_EXISTS');
    const stale = await call(app, 'PATCH', `/wms/vendors/ownership-rules/${r.id}`, both, {
      expectedVersion: r.version + 3,
      model: 'SOR',
    });
    expect(errorOf(stale).details?.reason).toBe('VERSION_CONFLICT');
    r = data<Rule>(
      await call(app, 'PATCH', `/wms/vendors/ownership-rules/${r.id}`, both, {
        expectedVersion: r.version,
        model: 'SOR',
      }),
    );
    r = data<Rule>(
      await call(app, 'POST', `/wms/vendors/ownership-rules/${r.id}/submit`, both, {
        expectedVersion: r.version,
      }),
    );
    expect(r.status).toBe('PENDING_APPROVAL');
    // The panel route has no approve; the maker cannot approve their own version.
    expect(
      (
        await call(app, 'POST', `/wms/vendors/ownership-rules/${r.id}/approve`, both, {
          expectedVersion: r.version,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await call(app, 'POST', `/admin/wms/vendors/ownership-rules/${r.id}/approve`, both, {
          expectedVersion: r.version,
        })
      ).statusCode,
    ).toBe(403);
    const all = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `/admin/wms/vendors/ownership-rules/${r.id}/approve`, checker, {
          expectedVersion: r.version,
        }),
      ),
    );
    expect(all.filter((x) => x.statusCode === 200)).toHaveLength(1);
    for (const x of all.filter((y) => y.statusCode !== 200)) expect(x.statusCode).toBe(409);
    const mirror = await db().wmsVendorVariant.findUnique({
      where: { vendorId_variantId: { vendorId, variantId: A } },
    });
    expect(mirror?.ownershipModel).toBe('SOR');

    const next = await activeRule('DISPATCH');
    expect(next.status).toBe('ACTIVE');
    const old = data<Rule & { history: unknown[] }>(
      await call(app, 'GET', `/wms/vendors/ownership-rules/${r.id}`, admin),
    );
    expect(old.status).toBe('SUPERSEDED');
    expect(old.history.length).toBeGreaterThan(0);
    const active = await db().wmsOwnershipRule.count({
      where: { vendorId, variantId: A, status: 'ACTIVE' },
    });
    expect(active).toBe(1);
  });

  it('title passes at the rule trigger (DISPATCH) once; an RTO reverses it once the units are back in stock', async () => {
    const d = await dispatched(3, customer());
    let rows = await titles(d.shipmentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'TRANSFER',
      sourceType: 'ALLOCATION',
      eventKey: 'TRANSFER',
      qty: 3,
      vendorId,
      titleTrigger: 'DISPATCH',
    });
    expect(await emitted('warehouse.title_transferred.v1', rows[0]?.id)).toBe(1);

    // Replay of the same move writes nothing (unique source × key).
    const s = await app.diContainer.resolve('fulfilmentRepository').shipment(d.shipmentId);
    if (s === null) throw new Error('shipment missing');
    await Promise.all(
      Array.from({ length: 5 }, () =>
        app.diContainer.resolve('runInTransaction')((tx) =>
          app.diContainer.resolve('titleEvents').onShipmentMove(tx, s, 'DISPATCHED'),
        ),
      ),
    );
    expect(await titles(d.shipmentId)).toHaveLength(1);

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
      },
    );
    expect(back.statusCode, back.body).toBe(200);
    // D-84: who pays is not known before the units are looked at.
    expect(await titles(d.shipmentId)).toHaveLength(1);
    const [rto] = await db().wmsReturn.findMany({ where: { shipmentId: d.shipmentId } });
    await restock(rto?.id ?? '');
    rows = await titles(d.shipmentId);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      kind: 'REVERSAL',
      sourceType: 'RTO',
      qty: 3,
      borneBy: null,
      reversesId: rows[0]?.id,
    });
    expect(await emitted('warehouse.title_reversed.v1', rows[1]?.id)).toBe(1);
    await call(app, 'POST', `/wms/dispatch/trips/${d.tripId}/complete`, admin, {
      closureNote: 'Closed by the consignment test',
    });
  });

  it('D-84: the title carries what the vendor and FarmX paid of the offers on its order line', async () => {
    const d = await dispatched(3, customer(), {
      memberDiscount: '30.00',
      vendorDiscounts: { [vendorId]: '10.00', [randomUUID()]: '99.00' },
    });
    const [t] = await titles(d.shipmentId);
    const res = await app.inject({
      method: 'GET',
      url: `/internal/wms/title-events/${t?.id ?? ''}`,
      headers: { 'x-internal-token': INTERNAL_TOKEN },
    });
    expect(data(res)).toMatchObject({
      vendorDiscountPaise: '1000',
      farmxDiscountPaise: '3000',
      hsnCode: '2309',
      warehouseGstin: null,
    });
    await call(app, 'POST', `/wms/dispatch/trips/${d.tripId}/complete`, admin, {
      closureNote: 'Closed by the consignment test',
    });
  });

  it('D-84: vendor-service reads the delivered units of a DISPATCH title; a missing unit counts once confirmed', async () => {
    const buyer = customer();
    const d = await dispatched(3, buyer);
    const [t] = await titles(d.shipmentId);
    const read = async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/internal/wms/title-events/${t?.id ?? ''}`,
        headers: { 'x-internal-token': INTERNAL_TOKEN },
      });
      expect(res.statusCode, res.body).toBe(200);
      return data<{ qty: number; delivered: { qty: number; at: string } | null }>(res);
    };
    expect(await read()).toMatchObject({ qty: 3, delivered: null });

    const otp =
      data<{ deliveryOtp: string | null }[]>(
        await call(app, 'GET', `/shipments?orderId=${d.orderId}`, buyer),
      )[0]?.deliveryOtp ?? '';
    const ok = await call(app, 'POST', `/wms/fulfilment/shipments/${d.shipmentId}/deliver`, admin, {
      otp,
      receiverName: 'Buyer',
      podReceipts: [pod(admin)],
      receivedLines: [{ lineNo: 1, qty: 2 }],
    });
    expect(ok.statusCode, ok.body).toBe(200);
    const part = await read();
    expect(part).toMatchObject({ qty: 3, delivered: { qty: 2 } });
    expect(new Date(part.delivered?.at ?? 0).getTime()).toBeGreaterThan(Date.now() - 60_000);
    // The title itself does not move at delivery: it passed at dispatch.
    expect(await titles(d.shipmentId)).toHaveLength(1);

    await db().wmsShipmentLine.updateMany({
      where: { shipmentId: d.shipmentId },
      data: { deliveredQty: 3 },
    });
    expect((await read()).delivered?.qty).toBe(3);
    await call(app, 'POST', `/wms/dispatch/trips/${d.tripId}/complete`, admin, {
      closureNote: 'Closed by the consignment test',
    });
  });

  it('new version (DELIVERY): title pending until delivery; customer return reverses only the returned units', async () => {
    await activeRule('DELIVERY');
    const buyer = customer();
    const d = await dispatched(4, buyer);
    expect(await titles(d.shipmentId)).toHaveLength(0);
    const kpis = data<{ titlePending: { units: number }; ageingRisk: { units: number } }>(
      await call(app, 'GET', `/wms/stock/ownership/kpis?warehouseId=${W}&fresh=true`, admin),
    );
    expect(kpis.titlePending.units).toBe(4);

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
    let rows = await titles(d.shipmentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'TRANSFER', qty: 4, titleTrigger: 'DELIVERY' });
    const after = data<{ titlePending: { units: number } }>(
      await call(app, 'GET', `/wms/stock/ownership/kpis?warehouseId=${W}&fresh=true`, admin),
    );
    expect(after.titlePending.units).toBe(0);
    await call(app, 'POST', `/wms/dispatch/trips/${d.tripId}/complete`, admin, {
      closureNote: 'Closed by the consignment test',
    });

    const [lot] = await db().wmsLotAllocation.findMany({
      where: { shipmentId: d.shipmentId, status: 'ISSUED' },
    });
    const orderReturnId = randomUUID();
    await deliver(app, 'order.return_approved.v1', {
      returnId: orderReturnId,
      returnNo: 'RET-26-0000977',
      orderId: d.orderId,
      orderNo: d.orderNo,
      shipmentId: d.shipmentId,
      biological: false,
      lines: [{ orderLineNo: 1, variantId: A, qty: 2 }],
      approvedAt: new Date().toISOString(),
    });
    const [ret] = await db().wmsReturn.findMany({ where: { orderReturnId } });
    const got = await call(app, 'POST', `/wms/returns/${ret?.id ?? ''}/receive`, admin, {
      expectedVersion: ret?.version ?? 0,
      lines: [
        {
          orderLineNo: 1,
          batchId: lot?.batchId ?? '',
          qty: 2,
          condition: 'INTACT',
          binId: bins[1],
        },
      ],
    });
    expect(got.statusCode, got.body).toBe(200);
    expect(await titles(d.shipmentId)).toHaveLength(1);
    await restock(ret?.id ?? '');
    rows = await titles(d.shipmentId);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      kind: 'REVERSAL',
      sourceType: 'RETURN',
      qty: 2,
      reversesId: rows[0]?.id,
    });

    const listed = data<Title[]>(
      await call(
        app,
        'GET',
        `/wms/vendors/title-events?vendorId=${vendorId}&warehouseId=${W}&kind=REVERSAL`,
        admin,
      ),
    );
    expect(listed.map((x) => x.id)).toContain(rows[1]?.id);
    const tl = data<{ steps: { step: string }[] }>(
      await call(
        app,
        'GET',
        `/wms/vendors/title-events/timeline?shipmentId=${d.shipmentId}`,
        admin,
      ),
    );
    expect(tl.steps.map((x) => x.step)).toEqual(
      expect.arrayContaining(['DISPATCHED', 'DELIVERED', 'TITLE_TRANSFER', 'TITLE_REVERSAL']),
    );
    const reviews = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(app, 'POST', `/wms/vendors/title-events/${rows[0]?.id ?? ''}/review`, admin, {
          remarks: 'Matched with the POD and invoice',
        }),
      ),
    );
    expect(reviews.filter((x) => x.statusCode === 200)).toHaveLength(1);
    for (const x of reviews.filter((y) => y.statusCode !== 200))
      expect(errorOf(x).details?.reason).toBe('ALREADY_REVIEWED');
  });

  it('LOSS: once per source × key with the list price snapshot; FarmX lines skipped', async () => {
    const sourceId = randomUUID();
    const loss = () =>
      app.diContainer.resolve('runInTransaction')((tx) =>
        app.diContainer.resolve('titleEvents').lossInTx(tx, {
          sourceType: 'WRITE_OFF',
          sourceId,
          refNo: 'WO-TEST',
          warehouseId: W,
          lines: [
            {
              key: 'line:1',
              ownerType: 'SOR',
              vendorId,
              variantId: A,
              batchId: randomUUID(),
              qty: 2,
            },
            {
              key: 'line:2',
              ownerType: 'FARMX',
              vendorId: null,
              variantId: A,
              batchId: randomUUID(),
              qty: 5,
            },
          ],
        }),
      );
    await Promise.all(Array.from({ length: 5 }, loss));
    const rows = await db().wmsTitleEvent.findMany({
      where: { sourceType: 'WRITE_OFF', sourceId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'LOSS',
      qty: 2,
      eventKey: 'line:1',
      listPricePaise: 90_000n,
    });
  });

  it('SOR window: past day 180 of the challan → DUE flag, hold + RTV draft once; re-receipt keeps the dates', async () => {
    const batchId = await receive(`S9-${TAG}`, 6, bins[1] ?? '');
    const old = new Date(Date.now() - 190 * 86_400_000);
    // D-84: the six months run from the vendor's challan, whatever day the goods were received.
    const challanDate = new Date(
      new Date(Date.now() - 200 * 86_400_000).toISOString().slice(0, 10),
    );
    await db().wmsStockPosition.updateMany({
      where: { warehouseId: W, batchId },
      data: { firstReceivedAt: old, challanDate },
    });

    const due = data<{ batchId: string; state: string; daysLeft: number }[]>(
      await call(
        app,
        'GET',
        `/wms/vendors/sor-returns-due?vendorId=${vendorId}&warehouseId=${W}`,
        admin,
      ),
    );
    expect(due.find((x) => x.batchId === batchId)).toMatchObject({ state: 'OVERDUE' });
    const kpis = data<{ ageingRisk: { units: number } }>(
      await call(app, 'GET', `/wms/stock/ownership/kpis?warehouseId=${W}&fresh=true`, admin),
    );
    expect(kpis.ageingRisk.units).toBeGreaterThanOrEqual(6);

    const job = app.diContainer.resolve('sorAgeing');
    await Promise.all([job.run(), job.run()]);
    await job.run();
    const flags = await db().wmsSorFlag.findMany({ where: { warehouseId: W, batchId } });
    expect(flags.map((f) => f.kind).sort()).toEqual(['DUE', 'RTV']);
    const holds = await db().wmsQualityHold.findMany({ where: { warehouseId: W, batchId } });
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({
      reasonCode: 'SOR_AGEING',
      status: 'DISPOSITION_PENDING',
      dispositionType: 'RTV',
    });
    const rtv = await db().wmsVendorReturn.findMany({
      where: { warehouseId: W, source: 'SOR_AGEING', sourceId: holds[0]?.id ?? '' },
    });
    expect(rtv).toHaveLength(1);
    expect(rtv[0]?.id).toBe(flags.find((f) => f.kind === 'RTV')?.rtvId);
    expect(
      (await outbox(app, 'warehouse.sor_return_due.v1', W)).some(
        (e) => e.vendorId === vendorId && e.step === 'RTV',
      ),
    ).toBe(true);

    // Same batch received again into another bin: the new position keeps the first dates.
    await receive(`S9-${TAG}`, 2, bins[0] ?? '');
    const positions = await db().wmsStockPosition.findMany({ where: { warehouseId: W, batchId } });
    expect(positions.length).toBeGreaterThan(1);
    for (const p of positions)
      expect([p.firstReceivedAt, p.challanDate]).toEqual([old, challanDate]);
  });

  it('SOR window: 30 days left = alert only, 10 days left = goes back; 11 days left does not', async () => {
    const day = (n: number) =>
      new Date(new Date(Date.now() + 330 * 60_000 - n * 86_400_000).toISOString().slice(0, 10));
    const ages = { 149: 'none', 150: 'DUE', 169: 'DUE', 170: 'DUE,RTV' } as const;
    const lots = new Map<string, string>();
    for (const [age, flags] of Object.entries(ages)) {
      const batchId = await receive(`W${age}-${TAG}`, 1, bins[1] ?? '');
      await db().wmsStockPosition.updateMany({
        where: { warehouseId: W, batchId },
        data: { challanDate: day(Number(age)) },
      });
      lots.set(batchId, flags);
    }
    await app.diContainer.resolve('sorAgeing').run();
    for (const [batchId, flags] of lots) {
      const rows = await db().wmsSorFlag.findMany({ where: { warehouseId: W, batchId } });
      expect(
        rows
          .map((f) => f.kind)
          .sort()
          .join() || 'none',
      ).toBe(flags);
    }
  });
});
