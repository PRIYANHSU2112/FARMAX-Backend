import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { FulfilmentFacts } from '../../src/adapters/order-client.js';
import { invoiceLinesHash } from '../../src/features/fulfilment/fulfilment.rules.js';
import {
  DB_URL,
  TEMPLATE,
  buildTestApp,
  call,
  data,
  deliver,
  errorOf,
  inventoryCutover,
  inventoryReservations,
  members,
  orderService,
  outbox,
  productFacts,
  randomCode,
  staff,
} from './harness.js';

/** D-57b Phase 3: fulfilment core (orders → shipments → FEFO → floor), compliance, hold, saga. */
let app: FastifyInstance;
const ALL = [
  'warehouse.view',
  'warehouse.configure',
  'warehouse.create',
  'inventory.view',
  'inventory.receive',
  'inventory.pick',
  'inventory.exception_raise',
  'quality.hold_release',
  'fulfilment.view',
  'fulfilment.manage',
  'fulfilment.reallocate',
  'fulfilment.fefo_override',
  'compliance.review',
];
const admin = staff(ALL);
const reviewer = staff(ALL);
const A = randomUUID();
const R = randomUUID();
const TAG = randomUUID().slice(0, 4).toUpperCase();
const idem = () => ({ 'idempotency-key': randomUUID() });
let W: { id: string; bins: string[] };
let W2: { id: string; bins: string[] };
const PIN = '534001';

const facts = (
  variantId: string,
  sku: string,
  name: string,
  extra: Record<string, unknown> = {},
) => ({
  variantId,
  productId: randomUUID(),
  sku,
  barcode: null,
  productName: name,
  variantName: name,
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
  ...extra,
});

const makeWarehouse = async (name: string) => {
  const id = data<{ id: string }>(
    await call(app, 'POST', '/admin/warehouses', admin, {
      code: randomCode('ff'),
      name,
      type: 'DEPOT',
      addressLine: 'Plot 9, Industrial Estate',
      city: 'Eluru',
      district: 'Eluru',
      stateCode: '37',
      pinCode: PIN,
      temperatureClasses: ['AMB'],
    }),
  ).id;
  const zone = data<{ id: string }>(
    await call(app, 'POST', `/admin/warehouses/${id}/zones`, admin, {
      code: 'A',
      name: 'Feed',
      temperatureClass: 'AMB',
    }),
  );
  await call(app, 'POST', `/admin/warehouses/${id}/zones/${zone.id}/racks`, admin, {
    maxWeightKg: 9000,
    volumeM3: 30,
    generateBins: { count: 3, maxWeightKg: 3000, volumeM3: 10 },
  });
  const bins = data<{ id: string }[]>(
    await call(app, 'GET', `/admin/warehouses/${id}/bins?limit=10`, admin),
  ).map((b) => b.id);
  return { id, bins };
};

const stockIn = async (
  warehouseId: string,
  lines: { variantId: string; batchNo: string; expiryDate: string; qty: number; binId: string }[],
) => {
  const r = await call(
    app,
    'POST',
    '/admin/wms/stock/receipts',
    admin,
    { warehouseId, lines },
    idem(),
  );
  expect(r.statusCode, r.body).toBe(201);
  for (const l of data<{ lines: { batchId: string }[] }>(r).lines)
    await call(app, 'POST', '/wms/stock/quality/release', admin, {
      warehouseId,
      batchId: l.batchId,
    });
};

const summary = (warehouseId: string, variantId: string) =>
  app.diContainer
    .resolve('db')
    .wmsStockSummary.findUnique({ where: { warehouseId_variantId: { warehouseId, variantId } } });

const orderFacts = (
  orderId: string,
  orderNo: string,
  lines: { variantId: string; qty: number }[],
): FulfilmentFacts => ({
  orderId,
  orderNo,
  userId: randomUUID(),
  farmId: randomUUID(),
  channel: 'APP',
  status: 'CONFIRMED',
  fulfilmentStage: null,
  paymentStatus: 'PAID',
  paymentMethod: 'ONLINE',
  refundStatus: 'NONE',
  customerPoRef: 'PO-8849201',
  deliveryPromise: null,
  placedAt: new Date().toISOString(),
  paidAt: new Date().toISOString(),
  confirmedAt: new Date().toISOString(),
  totals: { grandTotal: '1000.00', itemSubtotal: '950.00', freight: '50.00' },
  customer: {
    name: 'Ravi Kumar',
    phone: '+919999900000',
    farmName: 'Sri Lakshmi Poultry',
    farmCode: 'FARM-001',
    gstin: null,
  },
  shipTo: {
    name: 'Ravi Kumar',
    phone: '+919999900000',
    line1: 'Survey 12',
    line2: null,
    landmark: null,
    village: 'Pedavegi',
    mandal: null,
    district: 'Eluru',
    stateCode: '37',
    pinCode: PIN,
    latitude: 16.71,
    longitude: 81.1,
    formatted: 'Survey 12, Pedavegi, Eluru',
  },
  lines: lines.map((l, i) => ({
    lineNo: i + 1,
    variantId: l.variantId,
    productId: randomUUID(),
    sku: `SKU-${String(i)}`,
    name: `Product ${String(i)}`,
    temperatureClass: 'AMB',
    qty: l.qty,
    cancelledQty: 0,
    unitPrice: '50.00',
    lineTotal: (50 * l.qty).toFixed(2),
  })),
  payment: {
    method: 'ONLINE',
    instrument: 'upi',
    providerRefMasked: '••••1234',
    capturedAt: new Date().toISOString(),
  },
  version: 1,
});

/** placed → paid → committed (one warehouse) → confirmed. Returns the shipment. */
const placeOrder = async (
  lines: { variantId: string; qty: number; warehouseId: string }[],
  confirm = true,
) => {
  const orderId = randomUUID();
  const orderNo = `ORD-26-${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
  const reservationId = randomUUID();
  orderService.facts.set(orderId, orderFacts(orderId, orderNo, lines));
  await deliver(app, 'order.placed.v1', {
    orderId,
    orderNo,
    userId: randomUUID(),
    farmId: randomUUID(),
    grandTotal: '1000.00',
    paymentDueAt: new Date().toISOString(),
    shipTo: { name: 'Ravi Kumar', district: 'Eluru', pinCode: PIN },
  });
  await deliver(app, 'order.paid.v1', {
    orderId,
    orderNo,
    reservationId,
    paymentId: randomUUID(),
    amount: '1000.00',
  });
  await deliver(app, 'inventory.reservation_committed.v1', {
    reservationId,
    orderRef: orderId,
    recovered: false,
    lines,
  });
  if (confirm)
    await deliver(app, 'order.confirmed.v1', {
      orderId,
      orderNo,
      reservationId,
      confirmedAt: new Date().toISOString(),
      lines: lines.map((l, i) => ({ lineNo: i + 1, variantId: l.variantId, qty: l.qty })),
    });
  const shipments = await app.diContainer.resolve('fulfilmentRepository').shipmentsOfOrder(orderId);
  return { orderId, orderNo, reservationId, shipments };
};

describe.skipIf(DB_URL === undefined)('D-57b fulfilment core against Postgres', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await app.diContainer.resolve('db').wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    inventoryCutover.mode = 'WMS';
    // The invoice total becomes the shipment value: keep it below the "high value" limit.
    orderService.invoicePaise = 60_000;
    // Shelf-life rules are global: start clean (an earlier failed run may have left one).
    await app.diContainer.resolve('db').wmsShelfLifeRule.deleteMany({});
    productFacts.set(A, facts(A, `LF-${A.slice(0, 4)}`, 'Layer Feed 50 kg'));
    productFacts.set(
      R,
      facts(R, `AB-${R.slice(0, 4)}`, 'Enrofloxacin 1 L', {
        drugSchedule: 'H',
        isAntimicrobial: true,
        weightGrams: 1000,
      }),
    );
    W = await makeWarehouse('IT FF Main');
    W2 = await makeWarehouse('IT FF Second');
    await stockIn(W.id, [
      {
        variantId: A,
        batchNo: `F1-${TAG}`,
        expiryDate: '2027-01-15',
        qty: 10,
        binId: W.bins[0] ?? '',
      },
      {
        variantId: A,
        batchNo: `F2-${TAG}`,
        expiryDate: '2027-06-01',
        qty: 20,
        binId: W.bins[1] ?? '',
      },
      {
        variantId: R,
        batchNo: `R1-${TAG}`,
        expiryDate: '2027-03-01',
        qty: 10,
        binId: W.bins[2] ?? '',
      },
    ]);
    await stockIn(W2.id, [
      {
        variantId: A,
        batchNo: `G1-${TAG}`,
        expiryDate: '2027-02-01',
        qty: 15,
        binId: W2.bins[0] ?? '',
      },
    ]);
  });

  afterAll(async () => {
    await app.diContainer.resolve('db').wmsWarehouse.updateMany({
      where: { id: { in: [W.id, W2.id] } },
      data: { deletedAt: new Date() },
    });
    await app.close();
  });

  it('order → shipment RELEASED → FEFO → assign → pick → pack → QC → stage (stock follows)', async () => {
    const o = await placeOrder([{ variantId: A, qty: 12, warehouseId: W.id }]);
    const [s] = o.shipments;
    expect(s?.status).toBe('RELEASED');
    expect(s?.slaDueAt).not.toBeNull();
    const ev = (await outbox(app, 'shipment.status_changed.v1', W.id)) as {
      orderId: string;
      to: string;
      orderShipments: { status: string; version: number }[];
    }[];
    const ofOrder = ev.filter((e) => e.orderId === o.orderId);
    expect(ofOrder.map((e) => e.to)).toEqual(['PENDING_RELEASE', 'RELEASED']);
    // Each snapshot carries the shipment version, so order-service can keep the newest state.
    const [created, released] = ofOrder.map((e) => e.orderShipments[0]);
    expect(released?.status).toBe('RELEASED');
    expect(released?.version).toBeGreaterThan(created?.version ?? Infinity);

    const detail = data<{
      factsLoaded: boolean;
      customerPoRef: string;
      payment: { label: string };
    }>(await call(app, 'GET', `/wms/fulfilment/orders/${o.orderId}`, admin));
    expect(detail).toMatchObject({ factsLoaded: true, customerPoRef: 'PO-8849201' });
    expect(detail.payment.label).toBe('UPI · Paid in advance');
    for (const path of [
      'customer',
      'items',
      'activity',
      'audit',
      'hold',
      'allocation-candidates',
      'allocation-map',
      'shelf-life-check',
    ]) {
      const res = await call(app, 'GET', `/wms/fulfilment/orders/${o.orderId}/${path}`, admin);
      expect(res.statusCode, `${path} ${res.body}`).toBe(200);
    }
    const list = await call(
      app,
      'GET',
      `/wms/fulfilment/orders?tab=new&warehouseId=${W.id}&page=1`,
      admin,
    );
    expect(list.body).toContain(o.orderNo);

    const sid = s?.id ?? '';
    const lots = data<{ lots: { batchNo: string; recommended: boolean; proposedQty: number }[] }>(
      await call(app, 'GET', `/wms/fulfilment/shipments/${sid}/lines/1/lots`, admin),
    );
    expect(lots.lots.map((l) => [l.batchNo, l.recommended, l.proposedQty])).toEqual([
      [`F1-${TAG}`, true, 10],
      [`F2-${TAG}`, true, 2],
    ]);
    const res = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/allocations`, admin, {});
    expect(res.statusCode, res.body).toBe(201);
    expect(data<{ complete: boolean }>(res).complete).toBe(true);
    expect(await summary(W.id, A)).toMatchObject({ available: 18, reserved: 12 });

    const task = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/tasks`, admin, {
      assigneeUserId: admin,
      priority: 'PRIORITY',
    });
    expect(task.statusCode, task.body).toBe(201);
    const t = data<{ id: string; checklist: { key: string }[] }>(task);
    const tick = await call(
      app,
      'PUT',
      `/wms/fulfilment/tasks/${t.id}/checklist/${t.checklist[0]?.key ?? ''}`,
      admin,
      { done: true },
    );
    expect(data<{ checklistDone: number }>(tick).checklistDone).toBe(1);
    const mine = data<{ id: string }[]>(
      await call(app, 'GET', '/wms/fulfilment/tasks?assignee=me', admin),
    );
    expect(mine.some((x) => x.id === t.id)).toBe(true);

    expect(
      (
        await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pack`, admin, {
          packages: [{ packageType: 'BAG' }],
        })
      ).statusCode,
    ).toBe(409);
    const picked = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pick`, admin, {});
    expect(data<{ status: string }>(picked).status).toBe('PICKING');
    expect(
      (await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pick/complete`, admin)).statusCode,
    ).toBe(200);
    const packed = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pack`, admin, {
      packages: [{ packageType: 'BAG', count: 12, weightKg: 50 }],
    });
    expect(data<{ status: string }>(packed).status).toBe('QC');
    expect(await summary(W.id, A)).toMatchObject({ available: 18, reserved: 0, packed: 12 });
    const checks = ['qty_match', 'batch_match', 'packaging', 'labels'].map((key) => ({
      key,
      passed: true,
    }));
    expect(
      (await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/stage`, admin, {})).statusCode,
    ).toBe(409);
    expect(
      (await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/qc`, admin, { checks }))
        .statusCode,
    ).toBe(200);
    const staged = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/stage`, admin, {});
    expect(data<{ status: string }>(staged).status).toBe('READY_TO_DISPATCH');
    expect(
      data<{ status: string }>(await call(app, 'GET', `/wms/fulfilment/tasks/${t.id}`, admin))
        .status,
    ).toBe('DONE');

    for (const path of [
      `/fulfilment/dashboard/status-strip?warehouseId=${W.id}&fresh=1`,
      `/fulfilment/dashboard/kpis?warehouseId=${W.id}&fresh=1`,
      `/fulfilment/dashboard/trend?warehouseId=${W.id}`,
      `/fulfilment/dashboard/fulfilment-rate?warehouseId=${W.id}`,
      `/fulfilment/dashboard/status-mix?warehouseId=${W.id}`,
      `/fulfilment/dashboard/recent-orders?warehouseId=${W.id}`,
      '/fulfilment/dashboard/warehouse-performance?groupBy=type',
      `/fulfilment/dashboard/ops-status?warehouseId=${W.id}`,
      '/sync-status',
      '/fulfilment/nav-counts',
      `/fulfilment/orders/kpis?warehouseId=${W.id}`,
      '/fulfilment/orders/filter-options?field=pin',
      `/fulfilment/processing/counts?warehouseId=${W.id}`,
      `/fulfilment/processing?stage=ready&warehouseId=${W.id}&page=1`,
      `/fulfilment/processing/kpis?warehouseId=${W.id}&fresh=1`,
      `/fulfilment/shipments/${sid}`,
      `/fulfilment/shipments/${sid}/lines`,
      `/fulfilment/shipments/${sid}/allocation-summary`,
      `/fulfilment/shipments/${sid}/allocations`,
      `/fulfilment/operators?warehouseId=${W.id}`,
      '/fulfilment/task-templates/PICK_PACK',
      `/fulfilment/exceptions/kpis?warehouseId=${W.id}`,
      `/stock/reservations/kpis?warehouseId=${W.id}&fresh=1`,
      `/stock/reservations?tab=picked&warehouseId=${W.id}`,
      '/settings/sop',
      '/fulfilment/shelf-life-rules',
    ]) {
      const r1 = await call(app, 'GET', `/wms${path}`, admin);
      expect(r1.statusCode, `${path} ${r1.body}`).toBe(200);
      const r2 = await call(app, 'GET', `/admin/wms${path}`, admin);
      expect(r2.statusCode, `admin ${path} ${r2.body}`).toBe(200);
    }
    const strip = data<{ buckets: { key: string; count: number }[] }>(
      await call(
        app,
        'GET',
        `/wms/fulfilment/dashboard/status-strip?warehouseId=${W.id}&fresh=1`,
        admin,
      ),
    );
    expect(strip.buckets.find((x) => x.key === 'READY')?.count).toBeGreaterThanOrEqual(1);
  });

  it('compliance gate: regulated order waits; waiver with step-up; reviewer approves; hold; cancel frees lots', async () => {
    const o = await placeOrder([{ variantId: R, qty: 2, warehouseId: W.id }]);
    const sid = o.shipments[0]?.id ?? '';
    const blocked = await call(
      app,
      'POST',
      `/wms/fulfilment/shipments/${sid}/allocations`,
      admin,
      {},
    );
    expect(blocked.statusCode).toBe(409);
    expect(errorOf(blocked).details?.reason).toBe('COMPLIANCE_PENDING');
    const cases = data<{ id: string; orderId: string; skuLabel: string }[]>(
      await call(app, 'GET', '/wms/compliance/cases?status=PENDING', admin),
    );
    const c = cases.find((x) => x.orderId === o.orderId);
    expect(c?.skuLabel).toBe('1 SKUs (1 Restricted)');
    const detail = data<{ checklist: { id: string; type: string }[]; version: number }>(
      await call(app, 'GET', `/wms/compliance/cases/${c?.id ?? ''}`, admin),
    );
    expect(detail.checklist.map((x) => x.type)).toEqual(['VET_RX']);
    for (const p of [
      'kpis',
      `cases/${c?.id ?? ''}/restricted-ledger`,
      `cases/${c?.id ?? ''}/evidence`,
      'registry',
      'inspectors',
    ]) {
      const r = await call(app, 'GET', `/wms/compliance/${p}`, admin);
      expect(r.statusCode, `${p} ${r.body}`).toBe(200);
    }
    const noDoc = await call(
      app,
      'POST',
      `/wms/compliance/cases/${c?.id ?? ''}/checks/${detail.checklist[0]?.id ?? ''}/decision`,
      reviewer,
      { decision: 'VERIFIED' },
    );
    expect(errorOf(noDoc).details?.reason).toBe('DOCUMENT_MISSING');
    const early = await call(
      app,
      'POST',
      `/wms/compliance/cases/${c?.id ?? ''}/decision`,
      reviewer,
      { decision: 'APPROVE', expectedVersion: detail.version },
    );
    expect(errorOf(early).details?.reason).toBe('CHECKS_PENDING');
    const badCode = await call(
      app,
      'POST',
      `/wms/compliance/cases/${c?.id ?? ''}/waiver`,
      reviewer,
      { authorizationNo: 'F19-001', totpCode: '000000' },
    );
    expect(badCode.statusCode).toBe(422);
    const waived = await call(
      app,
      'POST',
      `/wms/compliance/cases/${c?.id ?? ''}/waiver`,
      reviewer,
      { authorizationNo: 'F19-001', totpCode: '123456' },
    );
    expect(waived.statusCode, waived.body).toBe(200);
    const v = data<{ version: number }>(waived).version;
    const ok = await call(app, 'POST', `/wms/compliance/cases/${c?.id ?? ''}/decision`, reviewer, {
      decision: 'APPROVE',
      expectedVersion: v,
    });
    expect(data<{ status: string }>(ok).status).toBe('APPROVED');

    expect(
      (await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/allocations`, admin, {}))
        .statusCode,
    ).toBe(201);
    expect(await summary(W.id, R)).toMatchObject({ available: 8, reserved: 2 });
    const held = await call(app, 'POST', `/wms/fulfilment/orders/${o.orderId}/hold`, admin, {
      reasonCode: 'CUSTOMER_REQUEST',
      note: 'Farmer asked to wait',
    });
    expect(held.statusCode, held.body).toBe(200);
    const soft = await app.diContainer
      .resolve('db')
      .wmsLotAllocation.findMany({ where: { shipmentId: sid, status: 'ALLOCATED' } });
    expect(soft.every((a) => a.soft)).toBe(true);
    const onHold = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pick`, admin, {});
    expect(errorOf(onHold).details?.reason).toBe('ON_HOLD');

    await deliver(app, 'order.cancelled.v1', {
      orderId: o.orderId,
      orderNo: o.orderNo,
      reservationId: o.reservationId,
      scope: 'FULL',
      lines: [],
      reasonCode: 'BUYER',
    });
    const after = await app.diContainer.resolve('fulfilmentRepository').shipment(sid);
    expect(after?.status).toBe('CANCELLED');
    expect(await summary(W.id, R)).toMatchObject({ available: 10, reserved: 0 });
    const hold = await app.diContainer.resolve('fulfilmentRepository').openHold(o.orderId);
    expect(hold).toBeNull();
  });

  it('reallocation saga: completes (lines move) or fails cleanly (locks released)', async () => {
    const o = await placeOrder([{ variantId: A, qty: 3, warehouseId: W.id }]);
    inventoryReservations.answer = {
      ok: false,
      definitive: true,
      reason: 'INSUFFICIENT_STOCK',
      message: 'no stock',
    };
    const failed = await call(
      app,
      'POST',
      `/admin/wms/fulfilment/orders/${o.orderId}/allocate`,
      admin,
      { warehouseId: W2.id, reason: 'Nearer warehouse' },
    );
    expect(failed.statusCode, failed.body).toBe(201);
    expect(data<{ status: string }>(failed).status).toBe('FAILED');
    const line = await app.diContainer
      .resolve('db')
      .wmsShipmentLine.findFirstOrThrow({ where: { shipmentId: o.shipments[0]?.id ?? '' } });
    expect(line.reallocationId).toBeNull();

    inventoryReservations.answer = { ok: true, replayed: false };
    const done = await call(
      app,
      'POST',
      `/admin/wms/fulfilment/orders/${o.orderId}/allocate`,
      admin,
      { warehouseId: W2.id, reason: 'Nearer warehouse' },
    );
    expect(data<{ status: string }>(done).status).toBe('COMPLETED');
    expect(inventoryReservations.reallocate.at(-1)).toMatchObject({
      reservationId: o.reservationId,
      moves: [{ variantId: A, fromWarehouseId: W.id, toWarehouseId: W2.id, qty: 3 }],
    });
    const shipments = await app.diContainer
      .resolve('fulfilmentRepository')
      .shipmentsOfOrder(o.orderId);
    expect(shipments.map((s) => [s.warehouseId === W.id ? 'W' : 'W2', s.status]).sort()).toEqual([
      ['W', 'CANCELLED'],
      ['W2', 'RELEASED'],
    ]);
    const scoped = staff([], { [W.id]: ALL.filter((k) => k !== 'fulfilment.reallocate') });
    const denied = await call(app, 'POST', `/wms/fulfilment/orders/${o.orderId}/allocate`, scoped, {
      warehouseId: W.id,
      reason: 'Move it back',
    });
    expect([403, 404]).toContain(denied.statusCode);
  });

  it('shortage → SHORTAGE exception (partial allocation); partial release shrinks the line; resolve', async () => {
    const o = await placeOrder([{ variantId: A, qty: 25, warehouseId: W.id }]);
    const sid = o.shipments[0]?.id ?? '';
    const res = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/allocations`, admin, {});
    expect(data<{ complete: boolean; short: { short: number }[] }>(res)).toMatchObject({
      complete: false,
      short: [{ short: 7 }],
    });
    const ex = data<{ id: string; type: string; shipmentId: string }[]>(
      await call(app, 'GET', `/wms/fulfilment/exceptions?warehouseId=${W.id}`, admin),
    );
    const shortage = ex.find((e) => e.shipmentId === sid && e.type === 'SHORTAGE');
    expect(shortage).toBeDefined();
    const csv = await call(
      app,
      'GET',
      `/wms/fulfilment/exceptions/export.csv?warehouseId=${W.id}`,
      admin,
    );
    expect(csv.headers['content-type']).toContain('text/csv');

    await deliver(app, 'inventory.reservation_released.v1', {
      reservationId: o.reservationId,
      orderRef: o.orderId,
      scope: 'PARTIAL',
      lines: [{ variantId: A, qty: 10, warehouseId: W.id }],
    });
    const s = await app.diContainer.resolve('fulfilmentRepository').shipment(sid);
    expect(s?.lines[0]).toMatchObject({ qty: 25, cancelledQty: 10, allocatedQty: 15 });
    expect(await summary(W.id, A)).toMatchObject({ available: 3, reserved: 15 });

    const resolved = await call(
      app,
      'POST',
      `/wms/fulfilment/exceptions/${shortage?.id ?? ''}/resolve`,
      admin,
      { action: 'NO_ACTION', note: 'Customer reduced the order' },
    );
    expect(data<{ status: string }>(resolved).status).toBe('RESOLVED');
    const split = await call(
      app,
      'POST',
      `/wms/fulfilment/exceptions/${shortage?.id ?? ''}/resolve`,
      admin,
      { action: 'SPLIT' },
    );
    expect(split.statusCode).toBe(409);
  });

  it('allocation reconcile acts only on the second run; jobs and admin settings', async () => {
    const o = await placeOrder([{ variantId: A, qty: 2, warehouseId: W2.id }]);
    inventoryReservations.openLines.set(W2.id, [
      {
        reservationId: o.reservationId,
        orderRef: o.orderId,
        variantId: A,
        heldQty: 1,
        issuedQty: 0,
      },
    ]);
    const jobs = app.diContainer.resolve('fulfilmentJobs');
    const first = await jobs.reconcileAllocations();
    expect(first.acted).toBe(0);
    await jobs.reconcileAllocations();
    const s = await app.diContainer
      .resolve('fulfilmentRepository')
      .shipment(o.shipments[0]?.id ?? '');
    expect(s?.lines[0]).toMatchObject({ qty: 2, cancelledQty: 1 });
    const report = data<{ mismatches: number }>(
      await call(app, 'GET', '/admin/wms/ops/reconcile/allocation', admin),
    );
    expect(report.mismatches).toBeGreaterThanOrEqual(1);
    inventoryReservations.openLines.clear();

    expect(await jobs.slaWatch()).toMatchObject({ checked: expect.any(Number) as number });
    expect(await app.diContainer.resolve('fulfilmentOrders').recoverReallocations()).toMatchObject({
      checked: expect.any(Number) as number,
    });
    expect(await app.diContainer.resolve('complianceService').escalate()).toMatchObject({
      checked: expect.any(Number) as number,
    });
    await jobs.rollup();

    const put = await call(app, 'PUT', '/admin/wms/fulfilment/settings', admin, {
      'fulfilment.pickTargetMin': 25,
    });
    expect(data(put)['fulfilment.pickTargetMin']).toBe(25);
    expect(
      (
        await call(app, 'PUT', '/wms/fulfilment/settings', admin, {
          'fulfilment.pickTargetMin': 25,
        })
      ).statusCode,
    ).toBe(404);
    const rule = await call(app, 'POST', '/admin/wms/fulfilment/shelf-life-rules', admin, {
      name: 'AP poultry 180 days',
      stateCode: '37',
      minRemainingDays: 180,
    });
    expect(rule.statusCode, rule.body).toBe(201);
    const o2 = await placeOrder([{ variantId: A, qty: 1, warehouseId: W2.id }]);
    const lots = data<{
      minShelfLifeDays: number;
      lots: { eligible: boolean; ineligibleReason: string | null }[];
    }>(
      await call(
        app,
        'GET',
        `/wms/fulfilment/shipments/${o2.shipments[0]?.id ?? ''}/lines/1/lots`,
        admin,
      ),
    );
    expect(lots.minShelfLifeDays).toBe(180);
    await call(
      app,
      'DELETE',
      `/admin/wms/fulfilment/shelf-life-rules/${data<{ id: string }>(rule).id}`,
      admin,
    );
  });

  // ── D-75 P1: fulfilment control + invoice at confirmation ──

  const repo = () => app.diContainer.resolve('fulfilmentRepository');
  const control = () => app.diContainer.resolve('fulfilmentControl');
  const invoices = () => app.diContainer.resolve('fulfilmentInvoices');
  const C = randomUUID();
  const D = randomUUID();
  const picker = randomUUID();

  it('D-75 auto FEFO after release → invoice from planned lines → amendment re-issues → documents', async () => {
    productFacts.set(
      C,
      facts(C, `VC-${C.slice(0, 4)}`, 'IB vaccine 1000 doses', { weightGrams: 100 }),
    );
    await stockIn(W.id, [
      {
        variantId: C,
        batchNo: `C1-${TAG}`,
        expiryDate: '2027-02-01',
        qty: 10,
        binId: W.bins[0] ?? '',
      },
      {
        variantId: C,
        batchNo: `C2-${TAG}`,
        expiryDate: '2027-08-01',
        qty: 20,
        binId: W.bins[1] ?? '',
      },
    ]);
    const o = await placeOrder([{ variantId: C, qty: 12, warehouseId: W.id }]);
    const sid = o.shipments[0]?.id ?? '';
    expect(o.shipments[0]?.status).toBe('RELEASED');
    // The sweep sees it while the post-release job has not run.
    const ctlRepo = app.diContainer.resolve('fulfilmentControlRepository');
    expect(
      (await ctlRepo.stuckReleased(new Date(Date.now() + 60_000), 500)).some((r) => r.id === sid),
    ).toBe(true);

    expect(await control().onReleased(sid)).toBe('ALLOCATED');
    expect(await control().onReleased(sid)).toBe('SKIPPED');
    let s = await repo().shipment(sid);
    expect(s?.status).toBe('ALLOCATED');
    expect(s?.invoiceDirtyAt).not.toBeNull();
    const daily = await app.diContainer.resolve('db').wmsFulfilmentDaily.findMany({
      where: { warehouseId: W.id },
      select: { autoAllocated: true },
    });
    expect(daily.reduce((n, d) => n + d.autoAllocated, 0)).toBeGreaterThanOrEqual(1);

    const calls = orderService.invoiceCalls.length;
    expect(await invoices().runOrder(o.orderId)).toEqual({ settled: 1, refused: 0 });
    expect(orderService.invoiceCalls.slice(calls)).toEqual([
      expect.objectContaining({
        shipmentId: sid,
        lines: [{ lineNo: 1, qty: 12 }],
        shipFrom: expect.objectContaining({
          stateCode: expect.stringMatching(/^\d{2}$/) as string,
        }) as object,
      }),
    ]);
    s = await repo().shipment(sid);
    const first = s?.invoiceDocNo ?? '';
    expect(first).toMatch(/^FX\/2627\//);
    expect(s).toMatchObject({
      invoiceHash: invoiceLinesHash([{ lineNo: 1, qty: 12 }]),
      invoiceDirtyAt: null,
    });
    // Clean: a second run calls nothing.
    await invoices().runOrder(o.orderId);
    expect(orderService.invoiceCalls.length).toBe(calls + 1);

    const docs = await call(app, 'GET', `/wms/fulfilment/shipments/${sid}/documents`, admin);
    expect(docs.statusCode, docs.body).toBe(200);
    expect(data<Record<string, Record<string, unknown>>>(docs)).toMatchObject({
      payment: { type: 'PREPAID', verified: true, outstandingPaise: 0 },
      invoice: { status: 'ISSUED', docNo: first, invoiceAt: 'CONFIRMATION' },
      deliveryNote: { status: 'AVAILABLE', pdfPath: `/fulfilment/shipments/${sid}/manifest.pdf` },
      ewayBill: { required: false, status: 'NOT_REQUIRED' },
    });

    // Amendment (2 units cancelled): flag set in the same tx, job voids + re-issues.
    await deliver(app, 'inventory.reservation_released.v1', {
      reservationId: o.reservationId,
      orderRef: o.orderId,
      scope: 'PARTIAL',
      lines: [{ variantId: C, qty: 2, warehouseId: W.id }],
    });
    s = await repo().shipment(sid);
    expect(s?.lines[0]).toMatchObject({ qty: 12, cancelledQty: 2, allocatedQty: 10 });
    expect(s?.invoiceDirtyAt).not.toBeNull();
    const mid = data<{ invoice: { status: string } }>(
      await call(app, 'GET', `/admin/wms/fulfilment/shipments/${sid}/documents`, admin),
    );
    expect(mid.invoice.status).toBe('UPDATING');
    await invoices().runOrder(o.orderId);
    expect(orderService.invoiceCalls.at(-1)?.lines).toEqual([{ lineNo: 1, qty: 10 }]);
    s = await repo().shipment(sid);
    expect(s?.invoiceReplacedDocNo).toBe(first);
    expect(s?.invoiceDocNo).not.toBe(first);
    expect(s?.invoiceDirtyAt).toBeNull();
    const notes = await app.diContainer
      .resolve('db')
      .wmsShipmentEvent.count({ where: { shipmentId: sid, action: 'INVOICE_ISSUED' } });
    expect(notes).toBe(2);

    const alloc = data<{ steps: { key: string; status: string }[]; nodes: { state: string }[] }>(
      await call(app, 'GET', `/wms/fulfilment/orders/${o.orderId}/allocation`, admin),
    );
    expect(alloc.steps.map((x) => [x.key, x.status])).toEqual([
      ['PREFERRED_NODE', 'SELECTED'],
      ['MOTHER_WAREHOUSE', 'STANDBY'],
      ['VENDOR', 'NOT_AVAILABLE'],
    ]);
    expect(alloc.nodes[0]?.state).toBe('ALLOCATED');
    const detail = data<{ paymentVerified: boolean; deliveryType: string; dueAt: string | null }>(
      await call(app, 'GET', `/wms/fulfilment/orders/${o.orderId}`, admin),
    );
    expect(detail).toMatchObject({ paymentVerified: true, deliveryType: 'STANDARD' });
  });

  it('D-75 pick plan → Confirm & assign ×10 (one task, picker notified) → summary + ops tabs', async () => {
    members.set(W.id, new Map([[picker, { roleId: TEMPLATE.id, roleKey: 'picker' }]]));
    const o = await placeOrder([{ variantId: C, qty: 3, warehouseId: W.id }]);
    const sid = o.shipments[0]?.id ?? '';
    await control().onReleased(sid);

    const plan = data<{
      suggestedPicker: { userId: string } | null;
      lines: {
        batchNo: string;
        qty: number;
        bin: { code: string } | null;
        pallet: string | null;
        quality: string | null;
      }[];
      actions: { assign: boolean };
    }>(await call(app, 'GET', `/wms/fulfilment/shipments/${sid}/pick-plan`, admin));
    expect(plan.suggestedPicker?.userId).toBe(picker);
    expect(plan.actions.assign).toBe(true);
    // C1 is held by the first order: FEFO takes the next lot.
    expect(plan.lines[0]).toMatchObject({ batchNo: `C2-${TAG}`, qty: 3, pallet: null });
    expect(plan.lines[0]?.bin?.code).toBeTruthy();

    const stranger = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/assign`, admin, {
      assigneeUserId: randomUUID(),
    });
    expect(stranger.statusCode).toBe(422);
    expect(errorOf(stranger).details?.reason).toBe('NOT_A_MEMBER');

    const runs = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `/wms/fulfilment/shipments/${sid}/assign`, admin, {}),
      ),
    );
    expect(runs.map((r) => r.statusCode).sort()).toEqual([200, ...Array<number>(9).fill(409)]);
    const won = runs.find((r) => r.statusCode === 200);
    if (won === undefined) throw new Error('no assign succeeded');
    const task = data<{ task: { taskNo: string; assigneeUserId: string } }>(won).task;
    expect(task.assigneeUserId).toBe(picker);
    expect(
      await app.diContainer
        .resolve('db')
        .wmsTask.count({ where: { shipmentId: sid, status: { not: 'CANCELLED' } } }),
    ).toBe(1);
    const s = await repo().shipment(sid);
    expect(s?.status).toBe('ASSIGNED');
    expect(s?.warehouseConfirmedBy).toBe(admin);
    const notices = await outbox(app, 'warehouse.user_notice.v1', W.id);
    expect(notices.some((n) => n.userId === picker && n.refNo === task.taskNo)).toBe(true);

    const sum = await call(
      app,
      'GET',
      `/wms/fulfilment/control/summary?warehouseId=${W.id}`,
      admin,
    );
    expect(sum.statusCode, sum.body).toBe(200);
    const k = data<{ kpis: Record<string, number>; rules: { steps: { status: string }[] } }>(sum);
    expect(k.kpis.autoAllocated).toBeGreaterThanOrEqual(2);
    expect(k.kpis.prepaidOrders).toBeGreaterThanOrEqual(2);
    expect(k.rules.steps[2]?.status).toBe('NOT_AVAILABLE');
    expect(
      (await call(app, 'GET', '/admin/wms/fulfilment/control/summary', admin)).statusCode,
    ).toBe(200);

    const page1 = await call(
      app,
      'GET',
      `/wms/fulfilment/ops/orders?warehouseId=${W.id}&tab=all&limit=1`,
      admin,
    );
    expect(page1.statusCode, page1.body).toBe(200);
    const b1 = page1.json<{
      data: { shipmentId: string }[];
      meta: { nextCursor: string | null; counts: { all: number } };
    }>();
    expect(b1.meta.counts.all).toBeGreaterThanOrEqual(2);
    expect(b1.meta.nextCursor).not.toBeNull();
    const page2 = page1.json<{ meta: { nextCursor: string } }>().meta.nextCursor;
    const b2 = (
      await call(
        app,
        'GET',
        `/wms/fulfilment/ops/orders?warehouseId=${W.id}&tab=all&limit=1&cursor=${page2}`,
        admin,
      )
    ).json<{ data: { shipmentId: string }[]; meta: { counts: unknown } }>();
    expect(b2.data[0]?.shipmentId).not.toBe(b1.data[0]?.shipmentId);
    expect(b2.meta.counts).toBeNull();
    const hv = (
      await call(app, 'GET', `/wms/fulfilment/ops/orders?warehouseId=${W.id}&tab=high_value`, admin)
    ).json<{ data: unknown[] }>();
    expect(hv.data).toHaveLength(0);
    const bad = await call(app, 'GET', `/wms/fulfilment/ops/orders?cursor=bm9wZQ`, admin);
    expect(bad.statusCode).toBe(422);
  });

  it('D-78 outbound lists: order tags, task search and band, operator shift, processing readiness', async () => {
    members.set(W.id, new Map([[picker, { roleId: TEMPLATE.id, roleKey: 'picker' }]]));
    const o = await placeOrder([{ variantId: C, qty: 1, warehouseId: W.id }]);
    const sid = o.shipments[0]?.id ?? '';
    await control().onReleased(sid);
    await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/assign`, admin, {});
    const get = async (url: string) => {
      const r = await call(app, 'GET', url, admin);
      expect(r.statusCode, `${url}: ${r.body}`).toBe(200);
      return r;
    };
    const s = await repo().shipment(sid);
    const orderNo = data<
      { orderNo: string; channel: string | null; priorityTag: string; slaDueAt: string | null }[]
    >(await get(`/wms/fulfilment/orders?warehouseId=${W.id}&held=false&limit=100`));
    expect(orderNo.length).toBeGreaterThan(0);
    expect(
      orderNo.every((r) => ['PRIORITY', 'HIGH_VALUE', 'REGULAR'].includes(r.priorityTag)),
    ).toBe(true);
    expect(
      data<unknown[]>(await get(`/wms/fulfilment/orders?warehouseId=${W.id}&held=true`)),
    ).toHaveLength(0);
    expect(data<unknown[]>(await get(`/wms/fulfilment/orders?channel=NOPE`))).toHaveLength(0);

    const tasks = data<
      {
        shipmentId: string;
        orderNo: string;
        assignee: { id: string } | null;
        priorityBand: string;
        firstBin: string | null;
        linesSummary: string;
      }[]
    >(
      await get(
        `/wms/fulfilment/tasks?warehouseId=${W.id}&q=${s?.shipmentNo ?? ''}&type=PICK_PACK`,
      ),
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      shipmentId: sid,
      assignee: { id: picker },
      linesSummary: '1 lines · 1 units',
    });
    expect(tasks[0]?.orderNo).toBeTruthy();
    expect(tasks[0]?.firstBin).toBeTruthy();
    const band = tasks[0]?.priorityBand ?? '';
    const other = band === 'URGENT' ? 'STANDARD' : 'URGENT';
    expect(
      data<unknown[]>(
        await get(
          `/wms/fulfilment/tasks?warehouseId=${W.id}&q=${s?.shipmentNo ?? ''}&priority=${other}`,
        ),
      ),
    ).toHaveLength(0);

    const ops = data<
      { userId: string; onShift: boolean; shift: unknown; completedToday: number }[]
    >(await get(`/wms/fulfilment/operators?warehouseId=${W.id}`));
    expect(ops.find((m) => m.userId === picker)).toMatchObject({ onShift: false, shift: null });
    expect(ops.every((m) => Number.isInteger(m.completedToday))).toBe(true);
    expect(
      data<unknown[]>(await get(`/wms/fulfilment/operators?warehouseId=${W.id}&onShift=true`)),
    ).toHaveLength(0);

    const proc = data<
      { shipmentId: string; packReadiness: string; priorityBand: string; packer: unknown }[]
    >(await get(`/wms/fulfilment/processing?warehouseId=${W.id}&q=${s?.shipmentNo ?? ''}`));
    expect(proc[0]).toMatchObject({ shipmentId: sid, packReadiness: 'WAITING_PICK', packer: null });
    expect(
      data<unknown[]>(
        await get(`/wms/fulfilment/processing?warehouseId=${W.id}&packerId=${picker}`),
      ),
    ).toHaveLength(0);
    expect(
      data<unknown[]>(await get(`/wms/fulfilment/exceptions?assigneeId=${picker}`)),
    ).toHaveLength(0);

    const pnp = data<{
      from: string;
      to: string;
      reworks: number;
      taskDistribution: unknown[];
      delta: { basis: string };
    }>(
      await get(
        `/wms/fulfilment/pnp/summary?warehouseId=${W.id}&from=2026-01-01&to=2026-01-07&fresh=true`,
      ),
    );
    expect(pnp).toMatchObject({
      from: '2026-01-01',
      to: '2026-01-07',
      reworks: 0,
      delta: { basis: 'PREVIOUS_PERIOD' },
    });
    expect(pnp.taskDistribution).toHaveLength(4);
    // D-78 C42
    const strip = data<{ buckets: { count: number; pct: number | null }[] }>(
      await get(
        `/wms/fulfilment/dashboard/status-strip?warehouseId=${W.id}&channel=NOPE&fresh=true`,
      ),
    );
    expect(strip.buckets.slice(0, -1).every((b) => b.count === 0)).toBe(true);
    expect(
      data<{ items: unknown[] }>(
        await get(`/wms/fulfilment/dashboard/recent-orders?warehouseId=${W.id}&channel=NOPE`),
      ).items,
    ).toHaveLength(0);
    expect(
      data<{ total: number }>(
        await get(`/wms/fulfilment/dashboard/status-mix?warehouseId=${W.id}&channel=NOPE`),
      ).total,
    ).toBe(0);
    expect(
      (await call(app, 'GET', '/wms/fulfilment/pnp/summary?from=2026-02-01&to=2026-01-01', admin))
        .statusCode,
    ).toBe(422);
  });

  it('D-75 two shipments: auto FEFO ×10 race, two-pass invoice, 3 tries → error + alert, retry', async () => {
    productFacts.set(
      D,
      facts(D, `VD-${D.slice(0, 4)}`, 'ND vaccine 500 doses', { weightGrams: 100 }),
    );
    await stockIn(W2.id, [
      {
        variantId: D,
        batchNo: `D1-${TAG}`,
        expiryDate: '2027-04-01',
        qty: 10,
        binId: W2.bins[1] ?? '',
      },
    ]);
    const o = await placeOrder([
      { variantId: C, qty: 3, warehouseId: W.id },
      { variantId: D, qty: 2, warehouseId: W2.id },
    ]);
    const [a, b] = [...o.shipments].sort((x, y) =>
      x.warehouseId === W.id ? -1 : y.warehouseId === W.id ? 1 : 0,
    );
    const before = (await summary(W2.id, D))?.reserved ?? 0;
    await Promise.all(
      [a, b].flatMap((s) => Array.from({ length: 5 }, () => control().onReleased(s?.id ?? ''))),
    );
    expect((await repo().shipment(a?.id ?? ''))?.status).toBe('ALLOCATED');
    expect((await repo().shipment(b?.id ?? ''))?.lines[0]?.allocatedQty).toBe(2);
    expect((await summary(W2.id, D))?.reserved).toBe(before + 2);

    // Pass 1 refuses B (quantity still held by A's old invoice), pass 2 issues it.
    orderService.refuseOnce.add(b?.id ?? '');
    const calls = orderService.invoiceCalls.length;
    expect(await invoices().runOrder(o.orderId)).toEqual({ settled: 2, refused: 0 });
    expect(orderService.invoiceCalls.length).toBe(calls + 3);
    expect((await repo().shipment(b?.id ?? ''))?.invoiceDocNo).toBeTruthy();

    // Every try refused: retried by the queue, then the error + INVOICE alert.
    await deliver(app, 'inventory.reservation_released.v1', {
      reservationId: o.reservationId,
      orderRef: o.orderId,
      scope: 'PARTIAL',
      lines: [{ variantId: C, qty: 1, warehouseId: W.id }],
    });
    orderService.invoiceAnswer = {
      ok: false,
      conflict: { message: 'Buyer GSTIN is invalid', details: { reason: 'INVOICE_INVALID' } },
    };
    await expect(invoices().runOrder(o.orderId, 1)).rejects.toThrow(/retrying/);
    expect(await invoices().runOrder(o.orderId, 3)).toEqual({ settled: 0, refused: 1 });
    orderService.invoiceAnswer = null;
    const failed = await repo().shipment(a?.id ?? '');
    expect(failed).toMatchObject({ invoiceError: 'Buyer GSTIN is invalid' });
    const ctlRepo = app.diContainer.resolve('fulfilmentControlRepository');
    const soon = new Date(Date.now() + 60_000);
    expect((await ctlRepo.dirtyOrders(soon, 500)).some((r) => r.orderId === o.orderId)).toBe(false);
    const alerts = (
      await Promise.all(
        invoices()
          .alertSources()
          .map((src) => src.candidates()),
      )
    ).flat();
    expect(alerts.some((x) => x.dedupeKey === `INVOICE:${a?.id ?? ''}`)).toBe(true);
    const docs = data<{ invoice: { status: string; canRetry: boolean } }>(
      await call(app, 'GET', `/wms/fulfilment/shipments/${a?.id ?? ''}/documents`, admin),
    );
    expect(docs.invoice).toMatchObject({ status: 'FAILED', canRetry: true });

    const retry = await call(
      app,
      'POST',
      `/wms/fulfilment/shipments/${a?.id ?? ''}/invoice`,
      admin,
    );
    expect(retry.statusCode, retry.body).toBe(200);
    expect(data<{ invoice: { status: string } }>(retry).invoice.status).toBe('UPDATING');
    expect((await ctlRepo.dirtyOrders(soon, 500)).some((r) => r.orderId === o.orderId)).toBe(true);
    // ×10 concurrent jobs: one active invoice, cache = order-service's answer.
    await Promise.all(Array.from({ length: 10 }, () => invoices().runOrder(o.orderId)));
    const done = await repo().shipment(a?.id ?? '');
    expect(done).toMatchObject({ invoiceError: null, invoiceDirtyAt: null });
    expect(done?.invoiceDocNo).toBe(orderService.invoices.get(a?.id ?? '')?.docNo);
    expect(done?.invoiceHash).toBe(invoiceLinesHash([{ lineNo: 1, qty: 2 }]));
  });

  it('D-75 order-service down or enqueue lost → flag stays → sweep finds it → invoice after restart', async () => {
    const E = randomUUID();
    productFacts.set(
      E,
      facts(E, `VE-${E.slice(0, 4)}`, 'ND vaccine 500 doses', { weightGrams: 100 }),
    );
    await stockIn(W.id, [
      {
        variantId: E,
        batchNo: `E1-${TAG}`,
        expiryDate: '2027-06-01',
        qty: 5,
        binId: W.bins[0] ?? '',
      },
    ]);
    const o = await placeOrder([{ variantId: E, qty: 3, warehouseId: W.id }]);
    const sid = o.shipments[0]?.id ?? '';
    expect(await control().onReleased(sid)).toBe('ALLOCATED');
    // order-service down: the job fails (BullMQ retries it) and the flag stays set.
    orderService.invoiceAnswer = 'UNAVAILABLE';
    await expect(invoices().runOrder(o.orderId)).rejects.toThrow(/unavailable/i);
    orderService.invoiceAnswer = null;
    expect(await repo().shipment(sid)).toMatchObject({ invoiceDocNo: null, invoiceError: null });
    // Job or enqueue lost: the sweep takes the order once its flag is 5 min old.
    const ctlRepo = app.diContainer.resolve('fulfilmentControlRepository');
    const swept = async () =>
      (await ctlRepo.dirtyOrders(new Date(Date.now() - 300_000), 500)).some(
        (r) => r.orderId === o.orderId,
      );
    expect(await swept()).toBe(false);
    await app.diContainer.resolve('db').wmsShipment.update({
      where: { id: sid },
      data: { invoiceDirtyAt: new Date(Date.now() - 600_000) },
    });
    expect(await swept()).toBe(true);
    expect(await invoices().recover()).toBeGreaterThanOrEqual(1);
    // order-service back: the swept job issues the invoice and clears the flag.
    expect(await invoices().runOrder(o.orderId)).toEqual({ settled: 1, refused: 0 });
    expect(await repo().shipment(sid)).toMatchObject({
      invoiceDirtyAt: null,
      invoiceError: null,
      invoiceDocNo: orderService.invoices.get(sid)?.docNo,
    });
  });
});
