import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { FulfilmentFacts } from '../../src/adapters/order-client.js';
import {
  DB_URL,
  TEMPLATE,
  buildTestApp,
  call,
  data,
  deliver,
  errorOf,
  inventoryCutover,
  members,
  orderService,
  productFacts,
  randomCode,
  staff,
} from './harness.js';

/** D-75 P2 picking: scan pick, short picks, waves, carts / put-walls, reads. Races ×10. */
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
  'fulfilment.supervise',
  'fulfilment.fefo_override',
  'labels.manage',
];
const admin = staff(ALL);
const sup = staff(ALL);
const PICKER_KEYS = ['fulfilment.view', 'inventory.pick', 'inventory.view'];
const picker = staff(PICKER_KEYS);
const picker2 = staff(PICKER_KEYS);
const TAG = randomUUID().slice(0, 4).toUpperCase();
const PIN = '534002';
const idem = () => ({ 'idempotency-key': randomUUID() });
const A = randomUUID(); // scan pick
const B = randomUUID(); // short picks
const U = randomUUID(); // unit QR
const Z = randomUUID(); // waves
const Y = randomUUID(); // zone wave
const X = randomUUID(); // another SKU (WRONG_SKU)
let W: { id: string; zoneA: string; zoneB: string; binsA: string[]; binsB: string[] };
const code = new Map<string, string>();

const facts = (variantId: string, sku: string) => ({
  variantId,
  productId: randomUUID(),
  sku,
  barcode: null,
  productName: sku,
  variantName: sku,
  manufacturerName: null,
  packSize: '1.000',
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
  weightGrams: 1000,
  minOrderQty: 1,
  maxOrderQty: null,
  version: 1,
});

const zoneWithBins = async (id: string, zoneCode: string, sortOrder: number) => {
  const zone = data<{ id: string }>(
    await call(app, 'POST', `/admin/warehouses/${id}/zones`, admin, { code: zoneCode, name: `Zone ${zoneCode}`, temperatureClass: 'AMB', sortOrder }),
  );
  await call(app, 'POST', `/admin/warehouses/${id}/zones/${zone.id}/racks`, admin, {
    maxWeightKg: 9000,
    volumeM3: 30,
    generateBins: { count: 3, maxWeightKg: 3000, volumeM3: 10 },
  });
  return zone.id;
};

const stockIn = async (lines: { variantId: string; batchNo: string; expiryDate: string; qty: number; binId: string }[]) => {
  const r = await call(app, 'POST', '/admin/wms/stock/receipts', admin, { warehouseId: W.id, lines }, idem());
  expect(r.statusCode, r.body).toBe(201);
  const out: string[] = [];
  for (const l of data<{ lines: { batchId: string }[] }>(r).lines) {
    await call(app, 'POST', '/wms/stock/quality/release', admin, { warehouseId: W.id, batchId: l.batchId });
    out.push(l.batchId);
  }
  return out;
};

const orderFacts = (orderId: string, orderNo: string, lines: { variantId: string; qty: number }[]): FulfilmentFacts => ({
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
  customerPoRef: null,
  deliveryPromise: null,
  placedAt: new Date().toISOString(),
  paidAt: new Date().toISOString(),
  confirmedAt: new Date().toISOString(),
  totals: { grandTotal: '1000.00', itemSubtotal: '1000.00', freight: '0.00' },
  customer: { name: 'Ravi Kumar', phone: '+919999900000', farmName: 'Sri Lakshmi Poultry', farmCode: 'FARM-001', gstin: null },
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
  payment: { method: 'ONLINE', instrument: 'upi', providerRefMasked: '••••1234', capturedAt: new Date().toISOString() },
  version: 1,
});

/** Paid + confirmed order at W, auto FEFO done: returns the ALLOCATED shipment. */
const allocatedOrder = async (lines: { variantId: string; qty: number }[]) => {
  const orderId = randomUUID();
  const orderNo = `ORD-26-${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
  const reservationId = randomUUID();
  const wl = lines.map((l) => ({ ...l, warehouseId: W.id }));
  orderService.facts.set(orderId, orderFacts(orderId, orderNo, lines));
  await deliver(app, 'order.placed.v1', { orderId, orderNo, userId: randomUUID(), farmId: randomUUID(), grandTotal: '1000.00', paymentDueAt: new Date().toISOString(), shipTo: { name: 'Ravi Kumar', district: 'Eluru', pinCode: PIN } });
  await deliver(app, 'order.paid.v1', { orderId, orderNo, reservationId, paymentId: randomUUID(), amount: '1000.00' });
  await deliver(app, 'inventory.reservation_committed.v1', { reservationId, orderRef: orderId, recovered: false, lines: wl });
  await deliver(app, 'order.confirmed.v1', { orderId, orderNo, reservationId, confirmedAt: new Date().toISOString(), lines: lines.map((l, i) => ({ lineNo: i + 1, variantId: l.variantId, qty: l.qty })) });
  const [s] = await app.diContainer.resolve('fulfilmentRepository').shipmentsOfOrder(orderId);
  if (s === undefined) throw new Error('no shipment');
  expect(await app.diContainer.resolve('fulfilmentControl').onReleased(s.id)).toBe('ALLOCATED');
  return { orderId, sid: s.id };
};

const assignTo = async (sid: string, userId: string) => {
  const r = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/assign`, admin, { assigneeUserId: userId });
  expect(r.statusCode, r.body).toBe(200);
};
const allocs = (sid: string) => app.diContainer.resolve('fulfilmentRepository').allocations(sid);
const shipment = (sid: string) => app.diContainer.resolve('fulfilmentRepository').shipment(sid);
const binCode = async (binId: string | null) =>
  (await app.diContainer.resolve('storageService').binLocations(binId === null ? [] : [binId])).get(binId ?? '')?.binCode ?? '';
const scan = (user: string, sid: string, body: Record<string, unknown>) =>
  call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pick/scan`, user, body);
const reason = (r: { statusCode: number; body: string }) => (r.statusCode >= 400 ? (errorOf(r as never).details?.reason ?? String(r.statusCode)) : 'OK');

describe.skipIf(DB_URL === undefined)('D-75 P2 picking against Postgres', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await app.diContainer.resolve('db').wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    inventoryCutover.mode = 'WMS';
    for (const [v, sku] of [[A, 'PA'], [B, 'PB'], [U, 'PU'], [Z, 'PZ'], [Y, 'PY'], [X, 'PX']] as const) productFacts.set(v, facts(v, `${sku}-${v.slice(0, 4)}`));
    const id = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', admin, {
        code: randomCode('pk'),
        name: 'IT Picking',
        type: 'DEPOT',
        addressLine: 'Plot 9, Industrial Estate',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: PIN,
        temperatureClasses: ['AMB'],
      }),
    ).id;
    const zoneA = await zoneWithBins(id, 'A', 1);
    const zoneB = await zoneWithBins(id, 'B', 2);
    const bins = data<{ id: string }[]>(await call(app, 'GET', `/admin/warehouses/${id}/bins?limit=20`, admin)).map((b) => b.id);
    const locs = await app.diContainer.resolve('storageService').binLocations(bins);
    W = {
      id,
      zoneA,
      zoneB,
      binsA: bins.filter((b) => locs.get(b)?.zoneId === zoneA),
      binsB: bins.filter((b) => locs.get(b)?.zoneId === zoneB),
    };
    for (const [b, l] of locs) code.set(b, l.binCode);
    members.set(id, new Map([[picker, { roleId: TEMPLATE.id, roleKey: 'picker' }], [picker2, { roleId: TEMPLATE.id, roleKey: 'picker' }]]));
    const [a0, a1, a2] = W.binsA;
    const [b0] = W.binsB;
    expect(W.binsA).toHaveLength(3);
    expect(W.binsB).toHaveLength(3);
    await stockIn([
      { variantId: A, batchNo: `A1-${TAG}`, expiryDate: '2027-01-15', qty: 10, binId: a0 ?? '' },
      { variantId: B, batchNo: `B1-${TAG}`, expiryDate: '2027-01-15', qty: 6, binId: a1 ?? '' },
      { variantId: B, batchNo: `B2-${TAG}`, expiryDate: '2027-05-01', qty: 10, binId: a2 ?? '' },
      { variantId: Z, batchNo: `Z1-${TAG}`, expiryDate: '2027-02-01', qty: 100, binId: a0 ?? '' },
      { variantId: Y, batchNo: `Y1-${TAG}`, expiryDate: '2027-02-01', qty: 3, binId: a0 ?? '' },
      // a1 / a2 get BIN_LOCATION blocks from the short-pick tests; B3 keeps B allocatable.
      { variantId: B, batchNo: `B3-${TAG}`, expiryDate: '2027-12-01', qty: 10, binId: W.binsB[2] ?? '' },
      { variantId: Y, batchNo: `Y2-${TAG}`, expiryDate: '2027-09-01', qty: 10, binId: b0 ?? '' },
    ]);
    const [u1] = await stockIn([{ variantId: U, batchNo: `U1-${TAG}`, expiryDate: '2027-03-01', qty: 5, binId: W.binsB[1] ?? '' }]);
    const gen = await call(app, 'POST', `/wms/stock/batches/${u1 ?? ''}/units/generate`, admin, { warehouseId: W.id });
    expect(gen.statusCode, gen.body).toBeLessThan(300);
    for (const [v, bc] of [[A, `BC-A-${TAG}`], [B, `BC-B-${TAG}`], [X, `BC-X-${TAG}`], [Z, `BC-Z-${TAG}`], [Y, `BC-Y-${TAG}`], [U, `BC-U-${TAG}`]] as const) {
      const m = await call(app, 'POST', '/wms/labels/barcode-maps', admin, { vendorBarcode: bc, variantId: v }, idem());
      expect(m.statusCode, m.body).toBe(201);
    }
  });

  afterAll(async () => {
    await app.diContainer.resolve('db').wmsWarehouse.updateMany({ where: { id: W.id }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('scan pick: refusals logged (409 expected vs scanned), barcode qty, ×10 beyond remaining → EXCESS, not assignee', async () => {
    const { sid } = await allocatedOrder([{ variantId: A, qty: 5 }]);
    await assignTo(sid, picker);
    const [a] = await allocs(sid);
    if (a === undefined) throw new Error('no allocation');
    const bin = await binCode(a.binId);
    const base = { allocationId: a.id, binCode: bin };

    const wrongBin = await scan(picker, sid, { ...base, binCode: code.get(W.binsB[0] ?? '') ?? 'X', code: `BC-A-${TAG}` });
    expect(wrongBin.statusCode).toBe(409);
    expect(errorOf(wrongBin).details).toMatchObject({ reason: 'WRONG_BIN', expected: { binCode: bin } });
    expect((errorOf(wrongBin).details as { scanned?: { binCode?: string } }).scanned?.binCode).toBeTruthy();
    expect(reason(await scan(picker, sid, { ...base, code: 'NOPE-0000' }))).toBe('UNKNOWN_CODE');
    expect(reason(await scan(picker, sid, { ...base, code: `BC-X-${TAG}` }))).toBe('WRONG_SKU');
    expect(reason(await scan(picker2, sid, { ...base, code: `BC-A-${TAG}` }))).toBe('NOT_ASSIGNEE');

    const okScan = await scan(picker, sid, { ...base, code: `BC-A-${TAG}`, qty: 2 });
    expect(okScan.statusCode, okScan.body).toBe(200);
    expect(data(okScan)).toMatchObject({ result: 'OK', qty: 2, picked: 2, remaining: 3, lineDone: false });
    expect((await shipment(sid))?.status).toBe('PICKING');
    expect(reason(await scan(picker, sid, { ...base, code: `BC-A-${TAG}`, qty: 4 }))).toBe('EXCESS');

    const runs = await Promise.all(Array.from({ length: 10 }, () => scan(picker, sid, { ...base, code: `BC-A-${TAG}` })));
    expect(runs.map(reason).sort()).toEqual([...Array<string>(7).fill('EXCESS'), 'OK', 'OK', 'OK']);
    const [after] = await allocs(sid);
    expect(after).toMatchObject({ pickedQty: 5, status: 'PICKED' });

    const db = app.diContainer.resolve('db');
    const logs = await db.$queryRaw<{ result: string; n: number }[]>`
      SELECT "result", count(*)::int AS n FROM "warehouse_scan_logs" WHERE "shipmentId" = ${sid}::uuid GROUP BY "result"`;
    const byResult = Object.fromEntries(logs.map((l) => [l.result, l.n]));
    expect(byResult).toMatchObject({ OK: 4, WRONG_BIN: 1, UNKNOWN_CODE: 1, WRONG_SKU: 1, EXCESS: 8 });
    const daily = await db.wmsFulfilmentDaily.findMany({ where: { warehouseId: W.id } });
    expect(daily.reduce((n, d) => n + d.scansOk, 0)).toBeGreaterThanOrEqual(4);
    expect(daily.reduce((n, d) => n + d.scansBad, 0)).toBeGreaterThanOrEqual(11);
    expect(daily.reduce((n, d) => n + d.itemsPicked, 0)).toBeGreaterThanOrEqual(5);

    const done = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pick/complete`, picker);
    expect(done.statusCode, done.body).toBe(200);
    expect((await shipment(sid))?.status).toBe('PACKING');
  });

  it('unit QR: barcode refused (UNIT_SCAN_REQUIRED), exact unit picked (swap), same unit on 2 phones → one wins', async () => {
    const { sid } = await allocatedOrder([{ variantId: U, qty: 3 }]);
    await assignTo(sid, picker);
    const [a] = await allocs(sid);
    if (a === undefined) throw new Error('no allocation');
    const base = { allocationId: a.id, binCode: await binCode(a.binId) };
    expect(reason(await scan(picker, sid, { ...base, code: `BC-U-${TAG}` }))).toBe('UNIT_SCAN_REQUIRED');

    const db = app.diContainer.resolve('db');
    const units = await db.wmsStockUnit.findMany({ where: { batchId: a.batchId }, orderBy: { seq: 'asc' } });
    const free = units.filter((u) => u.status === 'AVAILABLE');
    expect(units.filter((u) => u.status === 'RESERVED' && u.shipmentId === sid)).toHaveLength(3);
    const first = free[0]?.qrCode ?? '';
    const r1 = await scan(picker, sid, { ...base, code: first });
    expect(r1.statusCode, r1.body).toBe(200);
    expect(await db.wmsStockUnit.findUnique({ where: { qrCode: first } })).toMatchObject({ status: 'PICKED', shipmentId: sid });
    expect(reason(await scan(picker, sid, { ...base, code: first }))).toBe('UNIT_TAKEN');

    const second = free[1]?.qrCode ?? '';
    const race = await Promise.all([scan(picker, sid, { ...base, code: second }), scan(picker, sid, { ...base, code: second })]);
    expect(race.map(reason).sort()).toEqual(['OK', 'UNIT_TAKEN']);
    const mine = await db.wmsStockUnit.findMany({ where: { batchId: a.batchId, shipmentId: sid, status: 'PICKED' } });
    expect(mine.map((u) => u.qrCode).sort()).toEqual([first, second].sort());
    expect(await db.wmsStockUnit.count({ where: { batchId: a.batchId, shipmentId: sid, status: 'RESERVED' } })).toBe(1);
  });

  it('short pick: report ×2 → one; supervisor (not reporter) reallocates ×10 → one; bin blocked + counted; FEFO skips it', async () => {
    const { sid } = await allocatedOrder([{ variantId: B, qty: 5 }]);
    await assignTo(sid, picker);
    const [a] = await allocs(sid);
    if (a === undefined) throw new Error('no allocation');
    const shortBin = a.binId;
    const base = { allocationId: a.id, binCode: await binCode(a.binId) };
    expect((await scan(picker, sid, { ...base, code: `BC-B-${TAG}`, qty: 2 })).statusCode).toBe(200);

    const reports = await Promise.all(
      [0, 1].map(() => call(app, 'POST', `/wms/fulfilment/shipments/${sid}/short-picks`, picker, { allocationId: a.id, shortQty: 3, reasonCode: 'NOT_FOUND' }, idem())),
    );
    expect(reports.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const won = reports.find((r) => r.statusCode === 201);
    if (won === undefined) throw new Error('no report');
    const sp = data<{ id: string; spNo: string; version: number; expectedQty: number; shortQty: number }>(won);
    expect(sp).toMatchObject({ expectedQty: 3, shortQty: 3 });
    expect(sp.spNo).toMatch(/^SP-\d{4}-/);
    expect(reason(await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pick/complete`, picker))).toBe('PICK_INCOMPLETE');

    const detail = data<{ nextFefo: { batchNo: string }[]; bin: { id: string } }>(await call(app, 'GET', `/wms/fulfilment/short-picks/${sp.id}`, admin));
    expect(detail.nextFefo[0]?.batchNo).toBe(`B2-${TAG}`);
    expect((await call(app, 'POST', `/wms/fulfilment/short-picks/${sp.id}/reallocate`, picker, { expectedVersion: 0 })).statusCode).toBe(403);

    const runs = await Promise.all(
      Array.from({ length: 10 }, () => call(app, 'POST', `/wms/fulfilment/short-picks/${sp.id}/reallocate`, sup, { expectedVersion: sp.version })),
    );
    expect(runs.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(runs.filter((r) => r.statusCode !== 200).every((r) => ['ALREADY_RESOLVED', 'VERSION_CONFLICT'].includes(reason(r)))).toBe(true);
    const done = data<{ status: string; binExceptionId: string; countId: string }>(runs.find((r) => r.statusCode === 200) ?? runs[0] ?? won);
    expect(done.status).toBe('REALLOCATED');
    expect(done.binExceptionId).toBeTruthy();
    expect(done.countId).toBeTruthy();

    const rows = await allocs(sid);
    expect(rows.find((x) => x.id === a.id)).toMatchObject({ qty: 2, pickedQty: 2, status: 'PICKED' });
    const fresh = rows.find((x) => x.id !== a.id && x.status === 'ALLOCATED');
    expect(fresh).toMatchObject({ qty: 3 });
    expect(fresh?.binId).not.toBe(shortBin);
    const db = app.diContainer.resolve('db');
    expect(await db.wmsException.count({ where: { binId: shortBin, type: 'BIN_LOCATION', status: { in: ['OPEN', 'IN_REVIEW'] } } })).toBe(1);
    expect((await shipment(sid))?.lines[0]).toMatchObject({ allocatedQty: 5, pickedQty: 2 });

    // A new order skips the blocked bin even though its lot expires first.
    const next = await allocatedOrder([{ variantId: B, qty: 2 }]);
    expect((await allocs(next.sid))[0]?.binId).not.toBe(shortBin);

    // Pick the new lot → complete.
    if (fresh === undefined) throw new Error('no top-up');
    expect((await scan(picker, sid, { allocationId: fresh.id, binCode: await binCode(fresh.binId), code: `BC-B-${TAG}`, qty: 3 })).statusCode).toBe(200);
    const complete = await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pick/complete`, picker);
    expect(complete.statusCode, complete.body).toBe(200);
  });

  it('short pick escalate: reporter cannot decide (SAME_USER); SHORTAGE opened; pick/complete waits (SHORTAGE_OPEN); found → cancel', async () => {
    const { sid } = await allocatedOrder([{ variantId: B, qty: 3 }]);
    await assignTo(sid, picker);
    const [a] = await allocs(sid);
    if (a === undefined) throw new Error('no allocation');
    const base = { allocationId: a.id, binCode: await binCode(a.binId) };
    expect((await scan(picker, sid, { ...base, code: `BC-B-${TAG}` })).statusCode).toBe(200);
    const sp = data<{ id: string; version: number }>(
      await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/short-picks`, admin, { allocationId: a.id, shortQty: 2, reasonCode: 'DAMAGED' }, idem()),
    );
    expect(reason(await call(app, 'POST', `/wms/fulfilment/short-picks/${sp.id}/escalate`, admin, { note: 'Two cartons crushed', expectedVersion: 0 }))).toBe('SAME_USER');
    const esc = await call(app, 'POST', `/wms/fulfilment/short-picks/${sp.id}/escalate`, sup, { note: 'Two cartons crushed', expectedVersion: 0 });
    expect(esc.statusCode, esc.body).toBe(200);
    expect(data<{ status: string }>(esc).status).toBe('ESCALATED');
    expect(data<{ exceptionId: string | null }>(esc).exceptionId).toBeTruthy();
    expect(reason(await call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pick/complete`, picker))).toBe('SHORTAGE_OPEN');
    const ex = await call(app, 'GET', `/wms/fulfilment/exceptions?shipmentId=${sid}`, admin);
    expect(ex.statusCode, ex.body).toBe(200);
    expect(data<{ type: string }[]>(ex).some((e) => e.type === 'SHORTAGE')).toBe(true);

    // Units found after reporting: the picker picks them, completion waits for the open report, the reporter withdraws it.
    const o2 = await allocatedOrder([{ variantId: B, qty: 2 }]);
    await assignTo(o2.sid, picker);
    const [b] = await allocs(o2.sid);
    if (b === undefined) throw new Error('no allocation');
    const sp2 = data<{ id: string }>(
      await call(app, 'POST', `/wms/fulfilment/shipments/${o2.sid}/short-picks`, picker, { allocationId: b.id, shortQty: 1, reasonCode: 'NOT_FOUND' }, idem()),
    );
    expect((await scan(picker, o2.sid, { allocationId: b.id, binCode: await binCode(b.binId), code: `BC-B-${TAG}`, qty: 2 })).statusCode).toBe(200);
    expect(reason(await call(app, 'POST', `/wms/fulfilment/shipments/${o2.sid}/pick/complete`, picker))).toBe('SHORT_PICK_OPEN');
    expect(reason(await call(app, 'POST', `/wms/fulfilment/short-picks/${sp2.id}/reallocate`, sup, { expectedVersion: 0 }))).toBe('STALE_SHORT_PICK');
    expect((await call(app, 'POST', `/wms/fulfilment/short-picks/${sp2.id}/cancel`, picker, { expectedVersion: 0 })).statusCode).toBe(200);
    expect((await call(app, 'POST', `/wms/fulfilment/shipments/${o2.sid}/pick/complete`, picker)).statusCode).toBe(200);
  });

  it('waves: overlapping plans ×2 → one; no pick before release; slots unique; hold blocks slot; close by status; empty slot; consolidate; auto-close', async () => {
    const o = await Promise.all([1, 2, 3, 4].map(() => allocatedOrder([{ variantId: Z, qty: 2 }])));
    const [o1, o2, o3, o4] = o.map((x) => x.sid) as [string, string, string, string];
    const plan = (ids: string[]) =>
      call(app, 'POST', '/wms/fulfilment/waves', admin, { warehouseId: W.id, method: 'CART', groupBy: 'MANUAL', shipmentIds: ids }, idem());
    const both = await Promise.all([plan([o1, o2]), plan([o2, o3])]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const first = both.find((r) => r.statusCode === 201);
    if (first === undefined) throw new Error('no wave');
    let wave = data<{ id: string; waveNo: string; version: number; orders: { shipmentId: string }[] }>(first);
    expect(wave.waveNo).toMatch(/^WV-\d{6}-\d{2}$/);
    const inWave = wave.orders.map((m) => m.shipmentId);
    const [m1, m2] = inWave as [string, string];
    const other = [o1, o2, o3].find((s) => !inWave.includes(s)) ?? '';
    const waveY = data<{ id: string; version: number }>(await plan([other, o4]));

    // Nothing is picked before release; release needs a picker on a cart wave.
    const [a1] = await allocs(m1);
    if (a1 === undefined) throw new Error('no allocation');
    const base1 = { allocationId: a1.id, binCode: await binCode(a1.binId), code: `BC-Z-${TAG}` };
    expect(reason(await scan(admin, m1, base1))).toBe('WAVE_NOT_RELEASED');
    expect(reason(await call(app, 'POST', `/wms/fulfilment/waves/${wave.id}/release`, sup, { expectedVersion: wave.version }))).toBe('ASSIGNEE_REQUIRED');

    // Cart + slots: two waves race for slot 1 → one wins.
    const cart = data<{ id: string }>(await call(app, 'POST', '/wms/fulfilment/pick-containers', admin, { warehouseId: W.id, code: `CART-${TAG}`, type: 'CART', slotCount: 4 }, idem()));
    const slotRace = await Promise.all([
      call(app, 'POST', `/wms/fulfilment/waves/${wave.id}/slots`, admin, { containerId: cart.id, slots: [{ shipmentId: m1, slotNo: 1 }] }),
      call(app, 'POST', `/wms/fulfilment/waves/${waveY.id}/slots`, admin, { containerId: cart.id, slots: [{ shipmentId: other, slotNo: 1 }] }),
    ]);
    expect(slotRace.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const m1Has1 = slotRace[0].statusCode === 200;
    const putSlots = async (wid: string, slots: { shipmentId: string; slotNo: number }[]) => {
      const r = await call(app, 'POST', `/wms/fulfilment/waves/${wid}/slots`, admin, { containerId: cart.id, slots });
      expect(r.statusCode, r.body).toBe(200);
    };
    await putSlots(wave.id, [{ shipmentId: m1, slotNo: m1Has1 ? 1 : 2 }, { shipmentId: m2, slotNo: 3 }]);
    await putSlots(waveY.id, [{ shipmentId: other, slotNo: m1Has1 ? 2 : 1 }, { shipmentId: o4, slotNo: 4 }]);
    const m1Slot = m1Has1 ? 1 : 2;

    // Hold keeps the order in the wave; its slot is blocked, release reopens it.
    const m2Order = o.find((x) => x.sid === m2)?.orderId ?? '';
    expect((await call(app, 'POST', `/wms/fulfilment/orders/${m2Order}/hold`, admin, { reasonCode: 'CUSTOMER_REQUEST', note: 'Customer asked to wait' })).statusCode).toBe(200);
    const db = app.diContainer.resolve('db');
    expect(await db.wmsPickContainerSlot.findFirst({ where: { shipmentId: m2, status: { in: ['OPEN', 'BLOCKED'] } } })).toMatchObject({ status: 'BLOCKED', blockReason: 'HOLD' });
    expect((await call(app, 'POST', `/wms/fulfilment/orders/${m2Order}/release-hold`, admin, { note: 'ok' })).statusCode).toBe(200);
    expect(await db.wmsPickContainerSlot.findFirst({ where: { shipmentId: m2, status: { in: ['OPEN', 'BLOCKED'] } } })).toMatchObject({ status: 'OPEN', blockReason: null });

    wave = data(await call(app, 'GET', `/wms/fulfilment/waves/${wave.id}`, admin));
    const rel = await call(app, 'POST', `/wms/fulfilment/waves/${wave.id}/release`, sup, { assigneeUserId: picker, expectedVersion: wave.version });
    expect(rel.statusCode, rel.body).toBe(200);
    expect((await shipment(m1))?.status).toBe('ASSIGNED');
    expect((await scan(picker, m1, base1)).statusCode).toBe(200);

    // Close: m2 (ASSIGNED) goes back; m1 (PICKING) loses its picker and its slot waits to be emptied.
    wave = data(await call(app, 'GET', `/wms/fulfilment/waves/${wave.id}`, admin));
    const closed = await call(app, 'POST', `/wms/fulfilment/waves/${wave.id}/close`, sup, { reason: 'Shift change, re-plan', expectedVersion: wave.version });
    expect(closed.statusCode, closed.body).toBe(200);
    const cr = data<{ status: string; closeResult: { returned: string[]; unassigned: string[]; unload: { slotNo: number }[] } }>(closed);
    expect(cr.status).toBe('CLOSED');
    expect(cr.closeResult.returned).toHaveLength(1);
    expect(cr.closeResult.unassigned).toHaveLength(1);
    expect(cr.closeResult.unload).toEqual([expect.objectContaining({ slotNo: m1Slot })]);
    expect((await shipment(m2))?.status).toBe('ALLOCATED');
    // Slot released in raw SQL: stored as UTC wall time like Prisma (5434 runs in IST).
    const freed = await db.wmsPickContainerSlot.findFirst({ where: { shipmentId: m2, status: 'RELEASED' } });
    expect(Math.abs((freed?.releasedAt?.getTime() ?? 0) - Date.now())).toBeLessThan(120_000);
    expect((await shipment(m1))?.status).toBe('PICKING');
    expect(reason(await scan(picker, m1, base1))).toBe('NOT_ASSIGNEE');

    // The UNLOAD slot cannot take a new order until a supervisor confirms it is empty.
    const waveZ = data<{ id: string }>(await plan([m2]));
    expect(reason(await call(app, 'POST', `/wms/fulfilment/waves/${waveZ.id}/slots`, admin, { containerId: cart.id, slots: [{ shipmentId: m2, slotNo: m1Slot }] }))).toBe('SLOT_TAKEN');
    expect(reason(await call(app, 'POST', `/wms/fulfilment/pick-containers/${cart.id}/slots/${String(m1Slot)}/empty`, picker, {}))).toBe('403');
    expect((await call(app, 'POST', `/wms/fulfilment/pick-containers/${cart.id}/slots/${String(m1Slot)}/empty`, sup, { note: 'Emptied to returns' })).statusCode).toBe(200);
    await putSlots(waveZ.id, [{ shipmentId: m2, slotNo: m1Slot }]);

    // Consolidate wave Y: the picked order → PACKING, the unpicked one is skipped; then it closes by itself.
    const wy = data<{ version: number }>(await call(app, 'GET', `/wms/fulfilment/waves/${waveY.id}`, admin));
    expect((await call(app, 'POST', `/wms/fulfilment/waves/${waveY.id}/release`, sup, { assigneeUserId: picker, expectedVersion: wy.version })).statusCode).toBe(200);
    const pickAll = async (sid: string) => {
      for (const al of await allocs(sid))
        if (al.status === 'ALLOCATED')
          expect((await scan(picker, sid, { allocationId: al.id, binCode: await binCode(al.binId), code: `BC-Z-${TAG}`, qty: al.qty - al.pickedQty })).statusCode).toBe(200);
    };
    await pickAll(other);
    const c1 = data<{ consolidated: { shipmentId: string }[]; skipped: { shipmentId: string; reason: string }[] }>(
      await call(app, 'POST', `/wms/fulfilment/waves/${waveY.id}/consolidate`, admin, {}),
    );
    expect(c1.consolidated.map((x) => x.shipmentId)).toEqual([other]);
    expect(c1.skipped).toEqual([expect.objectContaining({ shipmentId: o4, reason: 'NOT_PICKED' })]);
    expect((await shipment(other))?.status).toBe('PACKING');
    await pickAll(o4);
    await call(app, 'POST', `/wms/fulfilment/waves/${waveY.id}/consolidate`, admin, {});
    expect((await shipment(o4))?.status).toBe('PACKING');
    await app.diContainer.resolve('fulfilmentWaves').autoClose(o4);
    expect((await db.wmsPickBatch.findUnique({ where: { id: waveY.id } }))?.status).toBe('CLOSED');
  });

  it('zone wave: release needs every zone operator; operators pick only their zone; zone pick path', async () => {
    const { sid } = await allocatedOrder([{ variantId: Y, qty: 5 }]);
    const lots = await allocs(sid);
    expect(lots).toHaveLength(2);
    const w = data<{ id: string; version: number; zones: { zoneId: string; code: string }[] }>(
      await call(app, 'POST', '/wms/fulfilment/waves', admin, { warehouseId: W.id, method: 'ZONE', shipmentIds: [sid] }, idem()),
    );
    expect(w.zones.map((z) => z.code).sort()).toEqual(['A', 'B']);
    const miss = await call(app, 'POST', `/wms/fulfilment/waves/${w.id}/release`, sup, { expectedVersion: w.version });
    expect(miss.statusCode).toBe(422);
    expect(errorOf(miss).details?.reason).toBe('ZONE_OPERATOR_MISSING');
    expect((await call(app, 'PATCH', `/wms/fulfilment/waves/${w.id}/zones/${W.zoneA}`, sup, { operatorUserId: picker })).statusCode).toBe(200);
    const after = data<{ version: number }>(await call(app, 'PATCH', `/wms/fulfilment/waves/${w.id}/zones/${W.zoneB}`, sup, { operatorUserId: picker2 }));
    const rel = await call(app, 'POST', `/wms/fulfilment/waves/${w.id}/release`, sup, { expectedVersion: after.version });
    expect(rel.statusCode, rel.body).toBe(200);

    const locs = await app.diContainer.resolve('storageService').binLocations(lots.map((l) => l.binId ?? ''));
    const inA = lots.find((l) => locs.get(l.binId ?? '')?.zoneId === W.zoneA);
    const inB = lots.find((l) => locs.get(l.binId ?? '')?.zoneId === W.zoneB);
    if (inA === undefined || inB === undefined) throw new Error('lots not in both zones');
    const body = async (l: typeof inA) => ({ allocationId: l.id, binCode: await binCode(l.binId), code: `BC-Y-${TAG}`, qty: l.qty });
    expect(reason(await scan(picker2, sid, await body(inA)))).toBe('NOT_ASSIGNEE');
    expect(reason(await scan(picker, sid, await body(inA)))).toBe('OK');
    expect(reason(await scan(picker2, sid, await body(inB)))).toBe('OK');

    const path = data<{ stops: { zone: { code: string } }[] }>(await call(app, 'GET', `/wms/fulfilment/waves/${w.id}/pick-path?zoneId=${W.zoneA}`, admin));
    expect(path.stops).toHaveLength(0);
  });

  it('reads: pnp summary, by zone, scans, eligible, processing (picked / type), KPIs, my tasks, pick lines + path, containers, admin mirror', async () => {
    const { sid } = await allocatedOrder([{ variantId: Z, qty: 1 }]);
    const ok = async (url: string, user = admin) => {
      const r = await call(app, 'GET', url, user);
      expect(r.statusCode, `${url}: ${r.body}`).toBe(200);
      return r;
    };
    const elig = data<{ items: { shipmentId: string; zones: { code: string }[] }[] }>(await ok(`/wms/fulfilment/waves/eligible?warehouseId=${W.id}`));
    expect(elig.items.find((i) => i.shipmentId === sid)?.zones.map((z) => z.code)).toEqual(['A']);
    await assignTo(sid, picker);

    const pnp = data<{ picking: Record<string, number>; today: Record<string, number | null> }>(await ok(`/wms/fulfilment/pnp/summary?warehouseId=${W.id}&fresh=true`));
    expect(pnp.picking.assigned).toBeGreaterThanOrEqual(1);
    expect(pnp.today.scansBad).toBeGreaterThan(0);
    expect(pnp.today.scanAccuracyPct).not.toBeNull();
    const zones = data<{ items: { zoneCode: string | null; lines: number }[] }>(await ok(`/wms/fulfilment/processing/by-zone?warehouseId=${W.id}`));
    expect(zones.items.some((z) => z.zoneCode === 'A' && z.lines >= 1)).toBe(true);
    const scans = await ok(`/wms/fulfilment/scans/recent?warehouseId=${W.id}&limit=5`);
    expect(data<unknown[]>(scans)).toHaveLength(5);
    const next = scans.json<{ meta: { nextCursor: string } }>().meta.nextCursor;
    expect(data<unknown[]>(await ok(`/wms/fulfilment/scans/recent?warehouseId=${W.id}&limit=5&cursor=${next}`)).length).toBeGreaterThan(0);

    const picked = data<{ status: string; coldRequired: boolean; zoneCodes: string[] }[]>(await ok(`/wms/fulfilment/processing?warehouseId=${W.id}&stage=picked&type=normal`));
    expect(picked.length).toBeGreaterThan(0);
    expect(picked.every((r) => r.status === 'PACKING' && !r.coldRequired)).toBe(true);
    const assigned = data<{ shipmentId: string; zoneCodes: string[]; assigneeName: string | null; packs: number }[]>(
      await ok(`/wms/fulfilment/processing?warehouseId=${W.id}&stage=allocated`),
    );
    expect(assigned.find((r) => r.shipmentId === sid)).toMatchObject({ zoneCodes: ['A'], packs: 1 });
    const kpis = data<{ queue: Record<string, number>; packing: Record<string, number> }>(await ok(`/wms/fulfilment/processing/kpis?warehouseId=${W.id}&fresh=true`));
    expect(kpis.queue.assigned).toBeGreaterThanOrEqual(1);
    expect(kpis.queue.cold).toBe(0);
    expect(kpis.packing.awaiting).toBeGreaterThanOrEqual(1);

    const mine = data<{ open: { source: string; firstLines?: { binCode: string | null }[] }[] }>(await ok(`/wms/floor/my-tasks?warehouseId=${W.id}`, picker));
    expect(mine.open.find((t) => t.source === 'PICK' && (t.firstLines?.length ?? 0) > 0)?.firstLines?.[0]?.binCode).toBeTruthy();
    const task = await app.diContainer.resolve('fulfilmentRepository').openTaskOf(app.diContainer.resolve('db'), sid);
    const lines = data<{ lines: { remaining: number }[] }>(await ok(`/wms/fulfilment/tasks/${task?.id ?? ''}/pick-lines`));
    expect(lines.lines[0]?.remaining).toBe(1);
    expect(data<{ stopCount: number }>(await ok(`/wms/fulfilment/shipments/${sid}/pick-path`)).stopCount).toBe(1);
    expect(data<unknown[]>(await ok(`/wms/fulfilment/short-picks?warehouseId=${W.id}&status=all`)).length).toBeGreaterThanOrEqual(3);
    expect(data<{ items: { code: string }[] }>(await ok(`/wms/fulfilment/pick-containers?warehouseId=${W.id}`)).items).toHaveLength(1);
    await ok(`/admin/wms/fulfilment/pnp/summary?warehouseId=${W.id}`);
    await ok(`/admin/wms/fulfilment/waves?warehouseId=${W.id}`);
  });
});
