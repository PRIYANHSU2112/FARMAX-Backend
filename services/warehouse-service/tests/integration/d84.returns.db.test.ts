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
  feedRows,
  inventoryCutover,
  outbox,
  productFacts,
  randomCode,
  staff,
} from './harness.js';

/**
 * D-84 step 4: who pays for vendor goods that come back damaged, never arrive or are destroyed. Every
 * unit is settled once: good units and the vendor's own fault go back to the vendor (REVERSAL), units
 * FarmX or the carrier spoiled stay sold (KEPT, or LOSS when title had not passed) and are worth ₹0.
 */
let app: FastifyInstance;
const ALL = [
  'warehouse.view',
  'warehouse.create',
  'warehouse.configure',
  'inventory.view',
  'inventory.receive',
  'inventory.pick',
  'inventory.adjust',
  'inventory.quarantine_release',
  'quality.view',
  'quality.hold_create',
  'quality.hold_release',
  'quality.deviation_close',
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
const finance = staff(['returns.view', 'quality.view', 'inventory.view', 'inventory.write_off']);
/** A = title at dispatch, B = title at fulfilment (two vendors), F = FarmX's own stock. */
const [A, B, F] = [randomUUID(), randomUUID(), randomUUID()];
const TAG = randomUUID().slice(0, 4).toUpperCase();
const PIN = '534012';
let W = '';
let bin = '';
let vehicleId = '';
let driverId = '';
const vendorOf: Record<string, string> = {};

interface Unit {
  id: string;
  qty: number;
  batchId: string;
  borneBy: string | null;
  suggestedBorneBy: string | null;
  ownerType: string | null;
  dispositionRef: string | null;
}
interface Ret {
  id: string;
  returnNo: string;
  type: string;
  status: string;
  version: number;
  units: Unit[];
}
interface Case {
  id: string;
  caseNo: string;
  kind: string;
  status: string;
  version: number;
  units: number;
  valuePaise: number;
  borneBy: string | null;
  lines: { allocationId: string; qty: number }[];
}

const db = () => app.diContainer.resolve('db');
const post = (path: string, user: string, body?: object) =>
  call(app, 'POST', path, user, body, { 'idempotency-key': randomUUID() });
const okPost = async <T>(path: string, user: string, body?: object): Promise<T> => {
  const r = await post(path, user, body);
  expect([200, 201], r.body).toContain(r.statusCode);
  return data<T>(r);
};
/** What the vendors' ledger is told about a shipment, after the sale itself: "kind source qty bearer". */
const decisions = async (shipmentId: string) =>
  (
    await db().wmsTitleEvent.findMany({
      where: { shipmentId, NOT: { sourceType: 'ALLOCATION' } },
    })
  )
    .map((t) => `${t.kind} ${t.sourceType} ${String(t.qty)} ${t.borneBy ?? '-'}`)
    .sort();
const onHand = async (variantId: string, ownerType: 'SOR' | 'FARMX' | 'LOSS_BOOKED') =>
  (
    await db().wmsStockPosition.findMany({ where: { warehouseId: W, variantId, ownerType } })
  ).reduce(
    (n, p) => ({
      available: n.available + p.available,
      returned: n.returned + p.returned,
      quarantined: n.quarantined + p.quarantined,
    }),
    { available: 0, returned: 0, quarantined: 0 },
  );
const receipt = (kind: 'image' | 'document') => {
  const body = Buffer.from(
    JSON.stringify({
      purpose: 'wms_document',
      key: `test/wms/${randomCode('d84')}.${kind === 'image' ? 'jpg' : 'pdf'}`,
      uploaderId: admin,
      kind,
      mime: kind === 'image' ? 'image/jpeg' : 'application/pdf',
      size: 4096,
      fileName: 'paper',
      scanStatus: 'CLEAN',
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
  ).toString('base64url');
  return `${body}.${createHmac('sha256', INTERNAL_TOKEN).update(body).digest('base64url')}`;
};

/** order → picked, packed, staged → trip departed. */
const dispatched = async (variantId: string, qty: number) => {
  const buyer = customer();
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
    lines: [{ warehouseId: W, variantId, qty }],
  });
  await deliver(app, 'order.confirmed.v1', {
    orderId,
    orderNo,
    reservationId,
    confirmedAt: new Date().toISOString(),
    lines: [{ lineNo: 1, variantId, qty }],
  });
  const [s] = await app.diContainer.resolve('fulfilmentRepository').shipmentsOfOrder(orderId);
  const shipmentId = s?.id ?? '';
  const path = `/wms/fulfilment/shipments/${shipmentId}`;
  await post(`${path}/allocations`, admin, {});
  await post(`${path}/tasks`, admin, { assigneeUserId: admin });
  await post(`${path}/pick`, admin, {});
  await post(`${path}/pick/complete`, admin);
  await post(`${path}/pack`, admin, { packages: [{ packageType: 'BAG', count: qty }] });
  await post(`${path}/qc`, admin, {
    checks: ['qty_match', 'batch_match', 'packaging', 'labels'].map((key) => ({
      key,
      passed: true,
    })),
  });
  await post(`${path}/stage`, admin, {});
  const trip = await okPost<{ id: string }>('/wms/dispatch/trips', admin, {
    warehouseId: W,
    shipmentIds: [shipmentId],
    vehicleId,
    driverId,
  });
  await db().wmsTrip.update({ where: { id: trip.id }, data: { flowVersion: 0 } });
  await okPost(`/wms/dispatch/trips/${trip.id}/depart`, admin, {});
  await post(`${path}/out-for-delivery`, admin);
  const close = () =>
    post(`/wms/dispatch/trips/${trip.id}/complete`, admin, { closureNote: 'Closed by the test' });
  return { orderId, orderNo, shipmentId, buyer, path, close };
};
type Sent = Awaited<ReturnType<typeof dispatched>>;

const delivered = async (d: Sent, received?: number) => {
  const otp =
    data<{ deliveryOtp: string | null }[]>(
      await call(app, 'GET', `/shipments?orderId=${d.orderId}`, d.buyer),
    )[0]?.deliveryOtp ?? '';
  await okPost(`${d.path}/deliver`, admin, {
    otp,
    receiverName: 'Buyer',
    podReceipts: [receipt('image')],
    ...(received === undefined ? {} : { receivedLines: [{ lineNo: 1, qty: received }] }),
  });
  await d.close();
};
/** Failed at the farm gate, back at the warehouse; `back` = units counted per lot (default all). */
const failed = async (d: Sent, back?: number) => {
  await okPost(`${d.path}/delivery-failed`, admin, { reason: 'Farm gate locked' });
  const [lot] = data<{ allocationId: string }[]>(
    await call(app, 'GET', `${d.path}/allocations`, admin),
  );
  await okPost(`${d.path}/return-to-warehouse`, admin, {
    reason: 'Returned after failed attempt',
    ...(back === undefined ? {} : { lots: [{ allocationId: lot?.allocationId, qty: back }] }),
  });
  await d.close();
};
const getReturn = async (id: string) =>
  data<Ret>(await call(app, 'GET', `/wms/returns/${id}`, admin));
const returnsOf = (shipmentId: string, type: string) =>
  db().wmsReturn.findFirstOrThrow({ where: { shipmentId, type }, orderBy: { id: 'desc' } });

/** Approved customer return, received at the warehouse as one row per unit. */
const cameBack = async (d: Sent, qty: number, reasonCode?: string) => {
  const orderReturnId = randomUUID();
  const variantId = (
    await db().wmsShipmentLine.findFirstOrThrow({ where: { shipmentId: d.shipmentId } })
  ).variantId;
  await deliver(app, 'order.return_approved.v1', {
    returnId: orderReturnId,
    returnNo: `RET-26-${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`,
    orderId: d.orderId,
    orderNo: d.orderNo,
    shipmentId: d.shipmentId,
    biological: false,
    ...(reasonCode === undefined ? {} : { reasonCode }),
    lines: [{ orderLineNo: 1, variantId, qty }],
    approvedAt: new Date().toISOString(),
  });
  const ret = await db().wmsReturn.findFirstOrThrow({ where: { orderReturnId } });
  const lot = await db().wmsLotAllocation.findFirstOrThrow({
    where: { shipmentId: d.shipmentId, status: 'ISSUED' },
  });
  return okPost<Ret>(`/wms/returns/${ret.id}/receive`, admin, {
    expectedVersion: ret.version,
    lines: Array.from({ length: qty }, () => ({
      orderLineNo: 1,
      batchId: lot.batchId,
      qty: 1,
      condition: 'INTACT',
      binId: bin,
    })),
  });
};
const inspect = (r: Ret, grades: string[]) =>
  okPost<Ret>(`/wms/returns/${r.id}/inspect`, admin, {
    expectedVersion: r.version,
    units: r.units.map((u, i) => ({ unitId: u.id, grade: grades[i] ?? grades[0] })),
  });
const dispose = (r: Ret, actions: { action: string; borneBy?: string }[]) =>
  post(`/wms/returns/${r.id}/disposition`, admin, {
    expectedVersion: r.version,
    units: r.units.map((u, i) => ({
      unitId: u.id,
      note: 'Decided after inspection',
      ...(actions[i] ?? actions[0]),
    })),
  });
const lossOf = async (shipmentId: string) => {
  const c = await db().wmsLossCase.findUniqueOrThrow({ where: { shipmentId } });
  return data<Case>(await call(app, 'GET', `/wms/returns/losses/${c.id}`, admin));
};

const stock = async (variantId: string, qty: number, vendorId?: string) => {
  const r = await okPost<{ lines: { batchId: string }[] }>('/admin/wms/stock/receipts', admin, {
    warehouseId: W,
    ...(vendorId === undefined ? {} : { vendorId }),
    lines: [
      {
        variantId,
        batchNo: `${variantId.slice(0, 4)}-${TAG}`,
        expiryDate: '2028-09-01',
        qty,
        binId: bin,
        ...(vendorId === undefined ? {} : { ownerType: 'SOR', vendorId }),
      },
    ],
  });
  await okPost('/wms/stock/quality/release', admin, {
    warehouseId: W,
    batchId: r.lines[0]?.batchId,
  });
};

describe.skipIf(DB_URL === undefined)('D-84 returns, losses and who pays (Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await db().wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    await db().wmsShelfLifeRule.deleteMany({});
    inventoryCutover.mode = 'WMS';
    for (const v of [A, B, F])
      productFacts.set(v, {
        variantId: v,
        productId: randomUUID(),
        sku: `D84-${v.slice(0, 4)}`,
        barcode: null,
        productName: `Mash ${v.slice(0, 4)}`,
        variantName: `Mash ${v.slice(0, 4)}`,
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
    W = (
      await okPost<{ id: string }>('/admin/warehouses', admin, {
        code: randomCode('d84'),
        name: 'IT D84 Returns Depot',
        type: 'DEPOT',
        addressLine: 'Road 9',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: PIN,
        temperatureClasses: ['AMB'],
      })
    ).id;
    const zone = await okPost<{ id: string }>(`/admin/warehouses/${W}/zones`, admin, {
      code: 'A',
      name: 'Feed',
      temperatureClass: 'AMB',
    });
    await post(`/admin/warehouses/${W}/zones/${zone.id}/racks`, admin, {
      maxWeightKg: 90_000,
      volumeM3: 300,
      generateBins: { count: 1, maxWeightKg: 90_000, volumeM3: 300 },
    });
    bin =
      data<{ id: string }[]>(
        await call(app, 'GET', `/admin/warehouses/${W}/bins?limit=10`, admin),
      )[0]?.id ?? '';
    for (const [variantId, titleTrigger] of [
      [A, 'DISPATCH'],
      [B, 'FULFILMENT'],
    ] as const) {
      const vendorId = (
        await okPost<{ id: string }>('/admin/wms/vendors', admin, {
          code: randomCode('V').slice(0, 20),
          name: `Vendor ${titleTrigger}`,
          defaultOwnership: 'SOR',
        })
      ).id;
      vendorOf[variantId] = vendorId;
      const rules = '/wms/vendors/ownership-rules';
      let rule = await okPost<{ id: string; version: number }>(rules, admin, {
        vendorId,
        variantId,
        model: 'SOR',
        titleTrigger,
        returnWindowDays: 180,
      });
      rule = await okPost(`${rules}/${rule.id}/submit`, admin, { expectedVersion: rule.version });
      await okPost(`/admin${rules}/${rule.id}/approve`, checker, { expectedVersion: rule.version });
      await stock(variantId, 120, vendorId);
      await db().wmsVariantProjection.update({ where: { variantId }, data: { mrp: '900.00' } });
    }
    await stock(F, 60);
    vehicleId = (
      await okPost<{ id: string }>('/wms/dispatch/vehicles', admin, {
        regNo: `AP41${TAG}`,
        warehouseId: W,
        vehicleClass: 'TRUCK',
        capacityKg: 50_000,
      })
    ).id;
    driverId = (
      await okPost<{ id: string }>('/wms/dispatch/drivers', admin, {
        name: 'Suresh',
        phone: '+919777766633',
        warehouseId: W,
      })
    ).id;
  }, 60_000);

  afterAll(async () => {
    await db().wmsWarehouse.update({ where: { id: W }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('customer return: good, vendor fault, transit damage and wrong pick are each charged to who caused them (×10 race)', async () => {
    const d = await dispatched(A, 6);
    await delivered(d);
    const before = await onHand(A, 'SOR');
    let r = await cameBack(d, 4, 'DAMAGED_IN_TRANSIT');
    // Received is not decided: the vendor's sale is untouched, the units are in stock as "returned".
    expect(await decisions(d.shipmentId)).toEqual([]);
    r = await inspect(r, ['RESELLABLE', 'DAMAGED', 'DAMAGED', 'DAMAGED']);
    r = await getReturn(r.id);
    expect(r.units.map((u) => [u.suggestedBorneBy, u.borneBy, u.ownerType])).toEqual([
      ['NOBODY', null, 'SOR'],
      ['LOGISTICS', null, 'SOR'],
      ['LOGISTICS', null, 'SOR'],
      ['LOGISTICS', null, 'SOR'],
    ]);
    const unsaid = await dispose(r, [{ action: 'RESTOCK' }, { action: 'DISPOSAL' }]);
    expect(unsaid.statusCode, unsaid.body).toBe(422);
    const plan = [
      { action: 'RESTOCK' },
      { action: 'DISPOSAL', borneBy: 'VENDOR' },
      { action: 'DISPOSAL', borneBy: 'LOGISTICS' },
      { action: 'DISPOSAL', borneBy: 'FARMX' },
    ];
    const all = await Promise.all(Array.from({ length: 10 }, () => dispose(r, plan)));
    expect(all.filter((x) => x.statusCode === 200)).toHaveLength(1);
    expect(all.filter((x) => x.statusCode === 409)).toHaveLength(9);

    expect(await decisions(d.shipmentId)).toEqual([
      'KEPT RETURN 1 FARMX',
      'KEPT RETURN 1 LOGISTICS',
      'REVERSAL RETURN 1 -',
      'REVERSAL RETURN 1 VENDOR',
    ]);
    r = await getReturn(r.id);
    expect(r.status).toBe('CLOSED');
    expect(r.units.map((u) => [u.borneBy, u.ownerType])).toEqual([
      ['NOBODY', 'SOR'],
      ['VENDOR', 'SOR'],
      ['LOGISTICS', 'LOSS_BOOKED'],
      ['FARMX', 'LOSS_BOOKED'],
    ]);
    const after = await onHand(A, 'SOR');
    expect([after.available - before.available, after.returned, after.quarantined]).toEqual([
      1, 0, 1,
    ]);
    expect(await onHand(A, 'LOSS_BOOKED')).toMatchObject({ available: 0, quarantined: 2 });
  });

  it('a unit FarmX paid for is destroyed: no second payment to the vendor, ₹0 on the write-off', async () => {
    const d = await dispatched(A, 2);
    await delivered(d);
    let r = await inspect(await cameBack(d, 1, 'WRONG_ITEM'), ['DAMAGED']);
    // Put on hold first: nobody pays until the hold is decided.
    r = data<Ret>(await dispose(r, [{ action: 'HOLD' }]));
    expect(await decisions(d.shipmentId)).toEqual([]);
    const holdId = r.units[0]?.dispositionRef ?? '';
    const hold = async () =>
      data<{
        version: number;
        dispositionId: string | null;
        returnedUnit: { open: boolean; suggestedBorneBy: string | null; borneBy: string | null };
      }>(await call(app, 'GET', `/wms/quarantine/holds/${holdId}`, admin));
    expect((await hold()).returnedUnit).toMatchObject({ open: true, suggestedBorneBy: 'FARMX' });

    const Q = '/wms/quarantine';
    let i = await okPost<{ id: string; version: number }>(
      `${Q}/holds/${holdId}/investigation`,
      admin,
    );
    i = data(
      await call(app, 'PATCH', `${Q}/investigations/${i.id}`, admin, {
        expectedVersion: i.version,
        findings: 'Wrong item picked, bag cut open by the buyer',
        rootCause: 'HANDLING',
      }),
    );
    i = await okPost(`${Q}/investigations/${i.id}/submit`, admin, { expectedVersion: i.version });
    const qa = staff(['quality.view', 'quality.hold_create', 'quality.deviation_close']);
    await okPost(`${Q}/investigations/${i.id}/decide`, qa, {
      expectedVersion: i.version,
      decision: 'DISPOSAL',
      note: 'Cannot be sold again',
    });
    const body = { type: 'DISPOSAL', reason: 'Bag cut open', reasonCode: 'DAMAGE' };
    const unsaid = await post(`${Q}/holds/${holdId}/disposition`, admin, {
      ...body,
      expectedVersion: (await hold()).version,
    });
    expect(unsaid.statusCode, unsaid.body).toBe(422);
    await okPost(`${Q}/holds/${holdId}/disposition`, admin, {
      ...body,
      borneBy: 'FARMX',
      expectedVersion: (await hold()).version,
    });
    expect(await decisions(d.shipmentId)).toEqual(['KEPT RETURN 1 FARMX']);
    expect((await hold()).returnedUnit).toMatchObject({ open: false, borneBy: 'FARMX' });

    const woId = (await hold()).dispositionId ?? '';
    interface WriteOff {
      status: string;
      version: number;
      lines: { ownerType: string; costBasis: string; unitCostPaise: number }[];
    }
    let wo = data<WriteOff>(await call(app, 'GET', `${Q}/write-offs/${woId}`, admin));
    expect(wo.lines).toMatchObject([
      { ownerType: 'LOSS_BOOKED', costBasis: 'BOOKED', unitCostPaise: 0 },
    ]);
    wo = await okPost(`${Q}/write-offs/${woId}/submit`, admin, { expectedVersion: wo.version });
    wo = await okPost(`/admin${Q}/write-offs/${woId}/qa-approve`, qa, {
      expectedVersion: wo.version,
    });
    if (wo.status === 'PENDING_FINANCE')
      wo = await okPost(`/admin${Q}/write-offs/${woId}/finance-approve`, finance, {
        expectedVersion: wo.version,
      });
    wo = await okPost(`${Q}/write-offs/${woId}/certificate`, admin, {
      expectedVersion: wo.version,
      receipt: receipt('document'),
    });
    expect(wo.status).toBe('POSTED');
    // Destroyed on paper and in stock, and still exactly one decision about this unit.
    expect(await db().wmsTitleEvent.count({ where: { sourceId: woId } })).toBe(0);
    expect(await decisions(d.shipmentId)).toHaveLength(1);
    expect(
      (await outbox(app, 'warehouse.vendor_charge_raised.v1', W)).filter(
        (e) => e.sourceId === woId,
      ),
    ).toEqual([]);
  });

  it('failed delivery with 2 of 10 units lost: good ones go back, the carrier pays for the lost ones', async () => {
    const d = await dispatched(A, 10);
    await failed(d, 8);
    const rto = await returnsOf(d.shipmentId, 'RTO');
    // The buyer is credited for all 10 units, whatever came back.
    expect(rto).toMatchObject({ status: 'RECEIVED', lines: [{ qty: 10, receivedQty: 8 }] });
    const open = await lossOf(d.shipmentId);
    expect(open).toMatchObject({ kind: 'LOST', status: 'OPEN', units: 2, borneBy: null });
    expect(await decisions(d.shipmentId)).toEqual([]);

    // The buyer never had these units, so it cannot have spoiled them.
    let r = await getReturn(rto.id);
    const blamed = await post(`/wms/returns/${r.id}/inspect`, admin, {
      expectedVersion: r.version,
      units: r.units.map((u) => ({ unitId: u.id, grade: 'NOT_ELIGIBLE' })),
    });
    expect(blamed.statusCode).toBe(422);
    r = await inspect(r, ['RESELLABLE']);
    expect((await dispose(r, [{ action: 'RESTOCK' }])).statusCode).toBe(200);

    const L = `/wms/returns/losses/${open.id}`;
    const submit = {
      expectedVersion: open.version,
      borneBy: 'LOGISTICS',
      reason: 'Lost by driver',
    };
    const c = await okPost<Case>(`${L}/submit`, admin, submit);
    expect(c.status).toBe('SUBMITTED');
    // Whoever only handles returns cannot confirm the loss.
    expect((await post(`${L}/confirm`, admin, { expectedVersion: c.version })).statusCode).toBe(
      403,
    );
    const all = await Promise.all(
      Array.from({ length: 10 }, () =>
        post(`/admin${L}/confirm`, finance, { expectedVersion: c.version }),
      ),
    );
    expect(all.filter((x) => x.statusCode === 200)).toHaveLength(1);
    expect(all.filter((x) => x.statusCode === 409)).toHaveLength(9);
    expect(await decisions(d.shipmentId)).toEqual([
      'KEPT LOSS_CASE 2 LOGISTICS',
      'REVERSAL RTO 8 -',
    ]);
    expect(await lossOf(d.shipmentId)).toMatchObject({ status: 'CONFIRMED', borneBy: 'LOGISTICS' });
    // Confirmed is final: the units cannot be "found" afterwards.
    const late = await post(`${L}/found`, admin, {
      expectedVersion: c.version + 1,
      note: 'Turned up later',
    });
    expect(errorOf(late).details?.reason).toBe('INVALID_STATE');
  });

  it('nothing came back at all: no grading, one loss case for everything', async () => {
    const d = await dispatched(A, 3);
    await failed(d, 0);
    expect(await returnsOf(d.shipmentId, 'RTO')).toMatchObject({
      status: 'CLOSED',
      lines: [{ qty: 3, receivedQty: 0 }],
      units: [],
    });
    expect(await lossOf(d.shipmentId)).toMatchObject({ kind: 'LOST', units: 3 });
  });

  it('short delivery: missing units wait, one turns up again, the vendor bears the other', async () => {
    const d = await dispatched(A, 5);
    await delivered(d, 3);
    let c = await lossOf(d.shipmentId);
    expect(c).toMatchObject({ kind: 'SHORT', status: 'OPEN', units: 2 });
    expect(await decisions(d.shipmentId)).toEqual([]);
    const before = await onHand(A, 'SOR');
    const L = `/wms/returns/losses/${c.id}`;
    const lot = c.lines[0]?.allocationId ?? '';
    const tooMany = await post(`${L}/found`, admin, {
      expectedVersion: c.version,
      lines: [{ allocationId: lot, qty: 3 }],
      note: 'Counted again',
    });
    expect(tooMany.statusCode).toBe(422);
    c = await okPost<Case>(`${L}/found`, admin, {
      expectedVersion: c.version,
      lines: [{ allocationId: lot, qty: 1 }],
      note: 'Left on the truck',
    });
    expect(c).toMatchObject({ status: 'OPEN', units: 1 });
    const found = await returnsOf(d.shipmentId, 'FOUND');
    const r = await inspect(await getReturn(found.id), ['RESELLABLE']);
    expect((await dispose(r, [{ action: 'RESTOCK' }])).statusCode).toBe(200);
    expect((await onHand(A, 'SOR')).available - before.available).toBe(1);
    // The order side is told nothing: it credited both units when the delivery was short.
    expect(
      (await outbox(app, 'warehouse.return_updated.v1', W)).filter((e) => e.returnId === found.id),
    ).toEqual([]);

    c = await okPost<Case>(`${L}/submit`, admin, {
      expectedVersion: c.version,
      borneBy: 'VENDOR',
      reason: 'Vendor carton was one short',
    });
    c = await okPost<Case>(`/admin${L}/confirm`, finance, { expectedVersion: c.version });
    expect(c.status).toBe('CONFIRMED');
    expect(await decisions(d.shipmentId)).toEqual([
      'REVERSAL LOSS_CASE 1 VENDOR',
      'REVERSAL RTO 1 -',
    ]);
  });

  it('"the buyer did get everything": the vendor is paid for the missing units; not once the loss is confirmed', async () => {
    const settle = async (d: Sent) => {
      const s = await okPost<{ version: number }>(`${d.path}/fulfil`, admin);
      return post(`${d.path}/settle`, admin, {
        resolution: 'CONFIRM_FULL',
        expectedVersion: s.version,
        note: 'Buyer confirmed on the phone',
      });
    };
    const d = await dispatched(A, 4);
    await delivered(d, 3);
    const ok = await settle(d);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await decisions(d.shipmentId)).toEqual(['KEPT LOSS_CASE 1 BUYER']);
    expect((await lossOf(d.shipmentId)).status).toBe('CANCELLED');

    const e = await dispatched(A, 4);
    await delivered(e, 3);
    const c = await lossOf(e.shipmentId);
    const L = `/wms/returns/losses/${c.id}`;
    const s = await okPost<Case>(`${L}/submit`, admin, {
      expectedVersion: c.version,
      borneBy: 'FARMX',
      reason: 'Loaded one bag less',
    });
    await okPost(`/admin${L}/confirm`, finance, { expectedVersion: s.version });
    expect(errorOf(await settle(e)).details?.reason).toBe('LOSS_CONFIRMED');
    expect(await decisions(e.shipmentId)).toEqual(['KEPT LOSS_CASE 1 FARMX']);
  });

  it('title that passes at fulfilment: decided only once it passed; a lost unit is paid at the list price', async () => {
    const d = await dispatched(B, 4);
    await delivered(d);
    const r = await inspect(await cameBack(d, 1), ['RESELLABLE']);
    const early = await dispose(r, [{ action: 'RESTOCK' }]);
    expect(errorOf(early).details?.reason).toBe('TITLE_PENDING');
    await okPost(`${d.path}/fulfil`, admin);
    expect((await dispose(r, [{ action: 'RESTOCK' }])).statusCode).toBe(200);
    expect(await decisions(d.shipmentId)).toEqual(['REVERSAL RETURN 1 -']);

    // Never delivered, so never sold: good units change nothing, spoiled ones are paid as a loss.
    const e = await dispatched(B, 3);
    await failed(e);
    const rto = await returnsOf(e.shipmentId, 'RTO');
    await db().wmsReturn.update({
      where: { id: rto.id },
      data: {
        units: (rto.units as { id: string; qty: number }[]).flatMap((u) => [
          { ...u, qty: 2 },
          { ...u, id: randomUUID(), qty: 1 },
        ]) as never,
      },
    });
    const x = await inspect(await getReturn(rto.id), ['RESELLABLE', 'DAMAGED']);
    const done = await dispose(x, [
      { action: 'RESTOCK' },
      { action: 'DISPOSAL', borneBy: 'LOGISTICS' },
    ]);
    expect(done.statusCode, done.body).toBe(200);
    const [loss] = await db().wmsTitleEvent.findMany({ where: { shipmentId: e.shipmentId } });
    expect(await decisions(e.shipmentId)).toEqual(['LOSS RTO 1 LOGISTICS']);
    expect(loss).toMatchObject({ listPricePaise: 90_000n, vendorId: vendorOf[B] });
  });

  it('FarmX’s own stock: no vendor entry; what the customer spoiled is worth ₹0, what FarmX spoiled is not yet', async () => {
    const d = await dispatched(F, 4);
    await delivered(d);
    const r = await inspect(await cameBack(d, 4), [
      'RESELLABLE',
      'DAMAGED',
      'NOT_ELIGIBLE',
      'DAMAGED',
    ]);
    const done = await dispose(r, [
      { action: 'RESTOCK' },
      { action: 'DISPOSAL', borneBy: 'FARMX' },
      { action: 'DISPOSAL' },
      { action: 'DISPOSAL', borneBy: 'LOGISTICS' },
    ]);
    expect(done.statusCode, done.body).toBe(200);
    expect(await decisions(d.shipmentId)).toEqual([]);
    expect((await onHand(F, 'FARMX')).quarantined).toBe(2);
    expect((await onHand(F, 'LOSS_BOOKED')).quarantined).toBe(1);
    // The logistics partner owes for the one it damaged; both losses post with their write-off.
    const rows = await feedRows<{ no: string }>(app, 'stock-losses');
    expect(rows.filter((x) => x.no === r.returnNo)).toMatchObject([
      {
        id: r.units[3]?.id,
        kind: 'CLAIM',
        borneBy: 'LOGISTICS',
        warehouseId: W,
        lines: [{ variantId: F, qty: 1, gstRateBp: 500 }],
      },
    ]);
  });

  it('month end: units already booked as a loss are in no closing stock, this month or next', async () => {
    const value = async () =>
      (await app.diContainer.resolve('valuationRepository').closing()).filter(
        (x) => x.warehouseId === W,
      );
    const before = await value();
    expect(before.map((x) => x.variantId)).toEqual([F]);
    const d = await dispatched(A, 10);
    await failed(d);
    const r = await inspect(await getReturn((await returnsOf(d.shipmentId, 'RTO')).id), [
      'DAMAGED',
    ]);
    expect((await dispose(r, [{ action: 'DISPOSAL', borneBy: 'FARMX' }])).statusCode).toBe(200);
    expect((await onHand(A, 'LOSS_BOOKED')).quarantined).toBeGreaterThanOrEqual(10);
    expect(await value()).toEqual(before);
    // They stay visible, apart from the vendor's stock.
    const own = data<{ ownerType: string; units: number }[]>(
      await call(
        app,
        'GET',
        `/wms/stock/records?warehouseId=${W}&ownerType=LOSS_BOOKED&limit=50`,
        admin,
      ),
    );
    expect(own.length).toBeGreaterThan(0);
  });

  it('consignment register: vendor stock per bin with its days left; what nobody decided is listed until it is', async () => {
    interface Lot {
      id: string;
      vendorId: string;
      units: number;
      undecided: number;
      challanDate: string;
      dueOn: string;
      returnBy: string;
      daysLeft: number;
      state: string;
      binCode: string | null;
    }
    const read = async <T>(path: string) => {
      const r = await app.inject({
        method: 'GET',
        url: `/internal/wms/accounting/${path}`,
        headers: { 'x-internal-token': INTERNAL_TOKEN },
      });
      expect(r.statusCode, r.body).toBe(200);
      return data<T>(r);
    };
    const lots = async (q = '') =>
      (
        await read<{ items: Lot[]; nextCursor: string | null }>(
          `consignment?warehouseId=${W}&limit=100${q}`,
        )
      ).items;
    const totals = () => read<Record<string, number>>(`consignment/totals?warehouseId=${W}`);
    const waiting = async (key: string) =>
      (
        await read<{ key: string; kind: string; units: number }[]>(
          `waiting?before=${new Date(Date.now() + 60_000).toISOString()}`,
        )
      ).find((w) => w.key.includes(key));
    const day = (offset: number) =>
      new Date(Date.now() + 19_800_000 + offset * 86_400_000).toISOString().slice(0, 10);

    // FarmX's own stock (F) and booked losses are not in it; the two vendors are.
    const all = await lots();
    expect(new Set(all.map((l) => l.vendorId))).toEqual(new Set([vendorOf[A], vendorOf[B]]));
    expect((await totals()).vendors).toBe(2);
    const inHand = await onHand(A, 'SOR');
    const mine = await lots(`&vendorId=${vendorOf[A] ?? ''}`);
    expect(mine.reduce((n, l) => n + l.units, 0)).toBe(inHand.available + inHand.quarantined);
    expect(mine.reduce((n, l) => n + l.undecided, 0)).toBe(inHand.returned);
    expect(mine[0]).toMatchObject({
      dueOn: day(180),
      returnBy: day(170),
      daysLeft: 180,
      state: 'OK',
    });

    // The clock runs from the vendor's challan; the nearest return date comes first, also over pages.
    const lot = mine.find((l) => l.binCode !== null && l.units > 0);
    const age = (days: number) =>
      db().wmsStockPosition.update({
        where: { id: lot?.id ?? '' },
        data: { challanDate: new Date(day(-days)) },
      });
    for (const [days, state] of [
      [149, 'OK'],
      [150, 'DUE_SOON'],
      [169, 'DUE_SOON'],
      [170, 'RETURN_NOW'],
      [180, 'RETURN_NOW'],
      [181, 'OVERDUE'],
    ] as const) {
      await age(days);
      expect((await lots())[0]).toMatchObject({ id: lot?.id, state, daysLeft: 180 - days });
      expect((await lots(`&state=${state}`)).map((l) => l.id)).toContain(lot?.id);
    }
    expect(await totals()).toMatchObject({ overdue: lot?.units, returnNow: 0, dueSoon: 0 });
    const seen: string[] = [];
    let cursor = '';
    do {
      const p = await read<{ items: Lot[]; nextCursor: string | null }>(
        `consignment?warehouseId=${W}&limit=1${cursor}`,
      );
      seen.push(...p.items.map((l) => l.id));
      cursor = p.nextCursor === null ? '' : `&cursor=${p.nextCursor}`;
    } while (cursor !== '');
    expect(seen).toEqual((await lots()).map((l) => l.id));
    await age(0);

    // A returned unit is not the vendor's stock again until someone decides, on hold or not.
    const d = await dispatched(A, 2);
    await delivered(d);
    const undecided = (await totals()).undecided ?? 0;
    let r = await cameBack(d, 2);
    expect((await totals()).undecided).toBe(undecided + 2);
    expect(await waiting(r.id)).toMatchObject({ kind: 'RETURN', units: 2 });
    r = await inspect(r, ['RESELLABLE', 'DAMAGED']);
    expect((await dispose(r, [{ action: 'RESTOCK' }, { action: 'HOLD' }])).statusCode).toBe(200);
    expect((await getReturn(r.id)).status).toBe('CLOSED');
    expect(await waiting(r.id)).toMatchObject({ kind: 'RETURN', units: 1 });
    const held = (await getReturn(r.id)).units.find((u) => u.borneBy === null);
    await okPost(`/wms/quarantine/holds/${held?.dispositionRef ?? ''}/cancel`, admin, {
      expectedVersion: 0,
      reason: 'Seal checked: nothing wrong',
    });
    expect(await waiting(r.id)).toBeUndefined();

    // A count that finds fewer vendor units books no loss by itself: it is listed until it is settled.
    const adjust = async (delta: number, reasonCode: string) => {
      const a = await okPost<{ id: string; version: number }>('/wms/stock/adjustments', admin, {
        warehouseId: W,
        reasonCode,
        lines: [{ positionId: lot?.id, status: 'AVAILABLE', delta }],
      });
      await okPost(`/wms/stock/adjustments/${a.id}/approve`, staff(ALL), {
        expectedVersion: a.version,
      });
    };
    await adjust(-2, 'CYCLE_COUNT');
    expect(await waiting(`${W}:`)).toMatchObject({ kind: 'COUNT', units: 2 });
    await adjust(2, 'FOUND_STOCK');
    expect(await waiting(`${W}:`)).toBeUndefined();
  });

  it('what a vendor sees as sold: the net of its sales; units FarmX paid for are not counted twice', async () => {
    const batchId = (
      await db().wmsStockPosition.findFirstOrThrow({ where: { warehouseId: W, variantId: A } })
    ).batchId;
    const sold = async () =>
      (
        await app.diContainer
          .resolve('vendorStockRepository')
          .batchTotals(vendorOf[A] ?? '', [batchId])
      )[0]?.sold ?? 0;
    const before = await sold();
    const d = await dispatched(A, 4);
    await delivered(d);
    expect((await sold()) - before).toBe(4);
    const r = await inspect(await cameBack(d, 3, 'WRONG_ITEM'), [
      'RESELLABLE',
      'DAMAGED',
      'DAMAGED',
    ]);
    const done = await dispose(r, [
      { action: 'RESTOCK' },
      { action: 'DISPOSAL', borneBy: 'VENDOR' },
      { action: 'DISPOSAL', borneBy: 'FARMX' },
    ]);
    expect(done.statusCode, done.body).toBe(200);
    expect((await sold()) - before).toBe(2);
  });

  it('no way around the decision: returned and vendor-owned units cannot be moved by a status change', async () => {
    const d = await dispatched(A, 2);
    await delivered(d);
    const r = await cameBack(d, 1);
    const move = (from: string, to: string, positionId: string) =>
      post('/wms/stock/status-changes', admin, {
        positionId,
        from,
        to,
        qty: 1,
        reason: 'Shortcut around the decision',
      });
    const unit = (await db().wmsReturn.findUniqueOrThrow({ where: { id: r.id } })).units as {
      positionId: string;
    }[];
    const positionId = unit[0]?.positionId ?? '';
    const back = await move('RETURNED', 'AVAILABLE', positionId);
    expect(back.statusCode, back.body).toBe(409);
    expect(errorOf(back).details?.reason).toBe('USE_RETURN');
  });

  it('race: found × confirm × confirm-full at the same moment settle a missing unit once', async () => {
    for (let n = 0; n < 3; n += 1) {
      const d = await dispatched(A, 3);
      await delivered(d, 2);
      const s = await okPost<{ version: number }>(`${d.path}/fulfil`, admin);
      const c = await lossOf(d.shipmentId);
      const L = `/wms/returns/losses/${c.id}`;
      const sub = await okPost<Case>(`${L}/submit`, admin, {
        expectedVersion: c.version,
        borneBy: 'FARMX',
        reason: 'Loaded one bag less',
      });
      const all = await Promise.all([
        post(`/admin${L}/confirm`, finance, { expectedVersion: sub.version }),
        post(`${L}/found`, admin, { expectedVersion: sub.version, note: 'On the truck' }),
        post(`${d.path}/settle`, admin, {
          resolution: 'CONFIRM_FULL',
          expectedVersion: s.version,
          note: 'Buyer confirmed on the phone',
        }),
      ]);
      expect(
        all.filter((x) => x.statusCode === 200),
        all.map((x) => x.body).join('\n'),
      ).toHaveLength(1);
      expect(all.filter((x) => x.statusCode === 409)).toHaveLength(2);
      const units = (await decisions(d.shipmentId)).length;
      expect(units).toBe((await lossOf(d.shipmentId)).status === 'FOUND' ? 0 : 1);
    }
  });

  it('two returns of one shipment received at once never take the same unit', async () => {
    const d = await dispatched(A, 4);
    await delivered(d);
    const both = await Promise.all([cameBack(d, 2), cameBack(d, 2)]);
    for (const r of both) {
      const x = await inspect(r, ['RESELLABLE']);
      expect((await dispose(x, [{ action: 'RESTOCK' }])).statusCode).toBe(200);
    }
    expect(await decisions(d.shipmentId)).toEqual(
      Array.from({ length: 4 }, () => 'REVERSAL RETURN 1 -'),
    );
    // All 4 are back: a third return of the same goods has nothing left to take.
    await expect(cameBack(d, 1)).rejects.toThrow(/409|not delivered/);
  });
});
