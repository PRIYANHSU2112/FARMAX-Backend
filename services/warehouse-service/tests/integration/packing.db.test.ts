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

/** D-75 P3 packing: pack scan, packages, verify, complete (QC), cartonisation, consumables, restock, delivery note. Races ×10. */
let app: FastifyInstance;
const ALL = [
  'warehouse.view',
  'warehouse.configure',
  'warehouse.create',
  'inventory.view',
  'inventory.receive',
  'inventory.pick',
  'inventory.restock_request',
  'quality.hold_release',
  'fulfilment.view',
  'fulfilment.manage',
  'fulfilment.supervise',
  'labels.manage',
];
const admin = staff(ALL);
const sup = staff(ALL);
const picker = staff(['fulfilment.view', 'inventory.pick', 'inventory.view']);
const TAG = randomUUID().slice(0, 4).toUpperCase();
const PIN = '534002';
const idem = () => ({ 'idempotency-key': randomUUID() });
const P = randomUUID(); // plain barcode
const U = randomUUID(); // unit QR
const X = randomUUID(); // not in any order (WRONG_SKU)
let W: { id: string; bins: string[] };
const M = { box: '', pallet: '', tape: '' };
let station = '';
const code = new Map<string, string>();

interface PackageView {
  id: string;
  boxNo: number;
  code: string;
  status: string;
  version: number;
  lengthCm: number | null;
  material: { id: string } | null;
  issueNote: string | null;
}
interface PackView {
  shipment: { shipmentNo: string };
  station: { id: string } | null;
  lines: { picked: number; scanned: number; remaining: number }[];
  packages: PackageView[];
  readiness: { allScanned: boolean; allVerified: boolean; canComplete: boolean; blockers: string[] };
}
interface Req {
  id: string;
  requestNo: string;
  status: string;
  version: number;
}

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

const db = () => app.diContainer.resolve('db');
const allocs = (sid: string) => app.diContainer.resolve('fulfilmentRepository').allocations(sid);
const shipment = (sid: string) => app.diContainer.resolve('fulfilmentRepository').shipment(sid);
const reason = (r: { statusCode: number; body: string }) => (r.statusCode >= 400 ? (errorOf(r as never).details?.reason ?? String(r.statusCode)) : 'OK');
const pack = (sid: string, body: Record<string, unknown>) => call(app, 'POST', `/wms/fulfilment/shipments/${sid}/pack/scan`, admin, body);
const material = async (body: Record<string, unknown>) => {
  const r = await call(app, 'POST', '/wms/fulfilment/pack-materials', admin, body, idem());
  expect(r.statusCode, r.body).toBe(201);
  return data<{ id: string }>(r).id;
};
const ledgerMatches = async (materialId: string) => {
  const moves = await db().wmsPackMaterialMove.findMany({ where: { warehouseId: W.id, materialId } });
  const st = await db().wmsPackMaterialStock.findUnique({ where: { materialId_warehouseId: { materialId, warehouseId: W.id } } });
  expect(moves.reduce((n, m) => n + m.qty, 0)).toBe(st?.onHand ?? 0);
  return { moves, onHand: st?.onHand ?? 0 };
};

/** Paid + confirmed order, auto FEFO, assigned, every line picked → PACKING. */
const packingOrder = async (lines: { variantId: string; qty: number }[]) => {
  const orderId = randomUUID();
  const orderNo = `ORD-26-${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
  const reservationId = randomUUID();
  orderService.facts.set(orderId, orderFacts(orderId, orderNo, lines));
  await deliver(app, 'order.placed.v1', { orderId, orderNo, userId: randomUUID(), farmId: randomUUID(), grandTotal: '1000.00', paymentDueAt: new Date().toISOString(), shipTo: { name: 'Ravi Kumar', district: 'Eluru', pinCode: PIN } });
  await deliver(app, 'order.paid.v1', { orderId, orderNo, reservationId, paymentId: randomUUID(), amount: '1000.00' });
  await deliver(app, 'inventory.reservation_committed.v1', { reservationId, orderRef: orderId, recovered: false, lines: lines.map((l) => ({ ...l, warehouseId: W.id })) });
  await deliver(app, 'order.confirmed.v1', { orderId, orderNo, reservationId, confirmedAt: new Date().toISOString(), lines: lines.map((l, i) => ({ lineNo: i + 1, variantId: l.variantId, qty: l.qty })) });
  const [s] = await app.diContainer.resolve('fulfilmentRepository').shipmentsOfOrder(orderId);
  if (s === undefined) throw new Error('no shipment');
  expect(await app.diContainer.resolve('fulfilmentControl').onReleased(s.id)).toBe('ALLOCATED');
  const as = await call(app, 'POST', `/wms/fulfilment/shipments/${s.id}/assign`, admin, { assigneeUserId: picker });
  expect(as.statusCode, as.body).toBe(200);
  for (const a of await allocs(s.id)) {
    const base = { allocationId: a.id, binCode: code.get(a.binId ?? '') ?? '' };
    const codes =
      a.variantId === U
        ? (await db().wmsStockUnit.findMany({ where: { batchId: a.batchId, shipmentId: s.id, status: 'RESERVED' } })).map((u) => ({ code: u.qrCode }))
        : [{ code: `BC-P-${TAG}`, qty: a.qty }];
    for (const c of codes) {
      const r = await call(app, 'POST', `/wms/fulfilment/shipments/${s.id}/pick/scan`, picker, { ...base, ...c });
      expect(r.statusCode, r.body).toBe(200);
    }
  }
  const done = await call(app, 'POST', `/wms/fulfilment/shipments/${s.id}/pick/complete`, picker, { note: 'left at bay 2' });
  expect(done.statusCode, done.body).toBe(200);
  expect((await shipment(s.id))?.status).toBe('PACKING');
  return s.id;
};

describe.skipIf(DB_URL === undefined)('D-75 P3 packing against Postgres', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await db().wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    inventoryCutover.mode = 'WMS';
    // The material master is global: earlier runs' containers must not win the carton choice.
    await db().wmsPackMaterial.updateMany({ where: { code: { startsWith: 'IT-' }, active: true }, data: { active: false } });
    for (const [v, sku] of [[P, 'KP'], [U, 'KU'], [X, 'KX']] as const) productFacts.set(v, facts(v, `${sku}-${v.slice(0, 4)}`));
    const id = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', admin, {
        code: randomCode('pa'),
        name: 'IT Packing',
        type: 'DEPOT',
        addressLine: 'Plot 9, Industrial Estate',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: PIN,
        temperatureClasses: ['AMB'],
      }),
    ).id;
    const zone = data<{ id: string }>(await call(app, 'POST', `/admin/warehouses/${id}/zones`, admin, { code: 'A', name: 'Zone A', temperatureClass: 'AMB', sortOrder: 1 }));
    await call(app, 'POST', `/admin/warehouses/${id}/zones/${zone.id}/racks`, admin, { maxWeightKg: 9000, volumeM3: 30, generateBins: { count: 3, maxWeightKg: 3000, volumeM3: 10 } });
    const bins = data<{ id: string }[]>(await call(app, 'GET', `/admin/warehouses/${id}/bins?limit=20`, admin)).map((b) => b.id);
    for (const [b, l] of await app.diContainer.resolve('storageService').binLocations(bins)) code.set(b, l.binCode);
    W = { id, bins };
    members.set(id, new Map([[picker, { roleId: TEMPLATE.id, roleKey: 'picker' }]]));
    const rec = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      admin,
      {
        warehouseId: id,
        lines: [
          { variantId: P, batchNo: `P1-${TAG}`, expiryDate: '2027-01-15', qty: 100, binId: bins[0] ?? '' },
          { variantId: U, batchNo: `U1-${TAG}`, expiryDate: '2027-03-01', qty: 6, binId: bins[1] ?? '' },
        ],
      },
      idem(),
    );
    expect(rec.statusCode, rec.body).toBe(201);
    for (const l of data<{ lines: { batchId: string }[] }>(rec).lines) await call(app, 'POST', '/wms/stock/quality/release', admin, { warehouseId: id, batchId: l.batchId });
    const u1 = data<{ lines: { batchId: string }[] }>(rec).lines[1]?.batchId ?? '';
    const gen = await call(app, 'POST', `/wms/stock/batches/${u1}/units/generate`, admin, { warehouseId: id });
    expect(gen.statusCode, gen.body).toBeLessThan(300);
    for (const [v, bc] of [[P, `BC-P-${TAG}`], [U, `BC-U-${TAG}`], [X, `BC-X-${TAG}`]] as const) {
      const m = await call(app, 'POST', '/wms/labels/barcode-maps', admin, { vendorBarcode: bc, variantId: v }, idem());
      expect(m.statusCode, m.body).toBe(201);
    }
    M.tape = await material({ code: `IT-TAPE-${TAG}`, name: 'Packing tape', kind: 'CONSUMABLE', uom: 'ROLL' });
    M.box = await material({ code: `IT-BOX-${TAG}`, name: 'Carton 40×30×30', kind: 'CONTAINER', packageType: 'BOX', lengthCm: 40, widthCm: 30, heightCm: 30, maxKg: 25, tareKg: 0.5, kit: [{ materialId: M.tape, qty: 2 }] });
    M.pallet = await material({ code: `IT-PAL-${TAG}`, name: 'Pallet', kind: 'CONTAINER', packageType: 'PALLET', lengthCm: 120, widthCm: 80, heightCm: 75, maxKg: 250, tareKg: 20 });
    const st = await call(app, 'POST', '/wms/fulfilment/pack-stations', admin, { warehouseId: id, code: `PS-${TAG}`, name: 'Packing station 1' }, idem());
    expect(st.statusCode, st.body).toBe(201);
    station = data<{ id: string }>(st).id;
  });

  afterAll(async () => {
    await db().wmsPackMaterial.updateMany({ where: { id: { in: Object.values(M) } }, data: { active: false } });
    await db().wmsWarehouse.updateMany({ where: { id: W.id }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('pack scan: refusals logged, barcode qty, ×10 beyond picked → EXCESS, never above picked', async () => {
    const sid = await packingOrder([{ variantId: P, qty: 5 }]);
    expect(reason(await pack(sid, { code: 'NOPE-0000' }))).toBe('UNKNOWN_CODE');
    expect(reason(await pack(sid, { code: `BC-X-${TAG}` }))).toBe('WRONG_SKU');
    const first = await pack(sid, { code: `BC-P-${TAG}`, qty: 2 });
    expect(first.statusCode, first.body).toBe(200);
    expect(data(first)).toMatchObject({ result: 'OK', qty: 2, remaining: 3, allScanned: false });
    expect(reason(await pack(sid, { code: `BC-P-${TAG}`, qty: 4 }))).toBe('EXCESS');

    const runs = await Promise.all(Array.from({ length: 10 }, () => pack(sid, { code: `BC-P-${TAG}` })));
    expect(runs.map(reason).sort()).toEqual([...Array<string>(7).fill('EXCESS'), 'OK', 'OK', 'OK']);
    expect((await allocs(sid))[0]).toMatchObject({ pickedQty: 5, packScannedQty: 5 });
    const view = data<PackView>(await call(app, 'GET', `/wms/fulfilment/shipments/${sid}/packing`, admin));
    expect(view.lines[0]).toMatchObject({ picked: 5, scanned: 5, remaining: 0 });
    expect(view.readiness).toMatchObject({ allScanned: true, allVerified: false, canComplete: false });

    const logs = await db().$queryRaw<{ result: string; n: number }[]>`
      SELECT "result", count(*)::int AS n FROM "warehouse_scan_logs" WHERE "shipmentId" = ${sid}::uuid AND "stage" = 'PACK' GROUP BY "result"`;
    expect(Object.fromEntries(logs.map((l) => [l.result, l.n]))).toEqual({ OK: 4, EXCESS: 8, UNKNOWN_CODE: 1, WRONG_SKU: 1 });
  });

  it('unit QR: barcode refused, a unit not picked for the order → NOT_PICKED, same unit again → DUPLICATE, race ×2 → one', async () => {
    const sid = await packingOrder([{ variantId: U, qty: 2 }]);
    const picked = await db().wmsStockUnit.findMany({ where: { shipmentId: sid, status: 'PICKED' }, orderBy: { seq: 'asc' } });
    expect(picked).toHaveLength(2);
    const [u1, u2] = picked;
    const other = await db().wmsStockUnit.findFirst({ where: { batchId: u1?.batchId ?? '', status: 'AVAILABLE' } });
    expect(reason(await pack(sid, { code: `BC-U-${TAG}` }))).toBe('UNIT_SCAN_REQUIRED');
    expect(reason(await pack(sid, { code: other?.qrCode ?? '' }))).toBe('NOT_PICKED');
    expect((await pack(sid, { code: u1?.qrCode ?? '' })).statusCode).toBe(200);
    expect(reason(await pack(sid, { code: u1?.qrCode ?? '' }))).toBe('DUPLICATE');
    const race = await Promise.all([0, 1].map(() => pack(sid, { code: u2?.qrCode ?? '' })));
    expect(race.map(reason).sort()).toEqual(['DUPLICATE', 'OK']);
    expect((await allocs(sid))[0]).toMatchObject({ pickedQty: 2, packScannedQty: 2 });
  });

  it('cartonisation → packages → verify (note, photo, ×2 race) → complete ×2 → QC PASS, stock PACKED, materials used → stage → delivery note', async () => {
    const sid = await packingOrder([{ variantId: P, qty: 4 }]);
    const url = `/wms/fulfilment/shipments/${sid}`;
    const complete = () => call(app, 'POST', `${url}/pack/complete`, admin, {}, idem());
    expect(reason(await complete())).toBe('PACK_SCAN_INCOMPLETE');
    expect((await pack(sid, { code: `BC-P-${TAG}`, qty: 4 })).statusCode).toBe(200);
    expect(reason(await complete())).toBe('NO_PACKAGES');

    const c = data<{ recommended: { material: { id: string }; packageCount: number } | null; requirements: { materialId: string; required: number }[] }>(
      await call(app, 'GET', `${url}/cartonisation`, admin),
    );
    expect(c.recommended).toMatchObject({ material: { id: M.box }, packageCount: 1 });
    // D-78 C38 (this order needs no cold chain).
    expect(c).toMatchObject({ handlingFlags: [], ruleChecks: [{ key: 'CONTAINER_AVAILABLE', ok: true }, { key: 'COLD_CAPABLE', ok: true }, { key: 'WEIGHT_LIMIT', ok: true }, { key: 'MATERIAL_STOCK', ok: false }] });
    expect(Object.fromEntries(c.requirements.map((r) => [r.materialId, r.required]))).toEqual({ [M.box]: 1, [M.tape]: 2 });
    const applied = await call(app, 'POST', `${url}/cartonisation/apply`, admin, {});
    expect(applied.statusCode, applied.body).toBe(200);
    expect(data<PackView>(applied).packages.map((p) => [p.boxNo, p.material?.id])).toEqual([[1, M.box]]);

    const tooMany = await call(app, 'PUT', `${url}/packages`, admin, { packages: Array.from({ length: 5 }, () => ({ materialId: M.box, count: 50 })) });
    expect(reason(tooMany)).toBe('TOO_MANY_PACKAGES');
    const saved = await call(app, 'PUT', `${url}/packages`, admin, { stationId: station, packages: [{ materialId: M.box, count: 2, netKg: 2 }] });
    expect(saved.statusCode, saved.body).toBe(200);
    const v1 = data<PackView>(saved);
    expect(v1.station?.id).toBe(station);
    // D-78 C39: 2 kg net + 0.5 kg carton; nothing weighed yet, so no range check.
    expect(v1.packages[0]).toMatchObject({ expectedGrossKg: 2.5, toleranceKg: 0.125, rangeChecks: [] });
    expect(v1.packages.map((p) => [p.boxNo, p.status, p.material?.id, p.lengthCm])).toEqual([
      [1, 'OPEN', M.box, 40],
      [2, 'OPEN', M.box, 40],
    ]);
    expect(v1.packages[0]?.code).toBe(`${v1.shipment.shipmentNo}-01`);
    expect(reason(await complete())).toBe('PACKAGES_NOT_VERIFIED');
    // D-78 C37: the station shows who is packing on it.
    const stations = data<{ items: { id: string; state: string; currentPacker: { id: string } | null }[] }>(
      await call(app, 'GET', `/wms/fulfilment/pack-stations?warehouseId=${W.id}`, admin),
    );
    expect(stations.items.find((x) => x.id === station)).toMatchObject({ state: 'ACTIVE', currentPacker: { id: admin } });

    const [p1, p2] = v1.packages;
    const checks = (failed: string[] = []) => ['WEIGHT_DIMENSIONS', 'SEAL_CONDITION', 'CONTENTS_MATCH', 'PHOTO_REVIEWED'].map((key) => ({ key, passed: !failed.includes(key) }));
    const verify = (p: PackageView | undefined, body: Record<string, unknown>) => call(app, 'POST', `${url}/packages/${p?.id ?? ''}/verify`, admin, body);
    const photo = ['wms/evidence/pkg.jpg'];
    expect(reason(await verify(p1, { expectedVersion: 0, grossKg: 2.6, checks: checks(['SEAL_CONDITION']), photoKeys: photo }))).toBe('ISSUE_NOTE_REQUIRED');
    expect(reason(await verify(p1, { expectedVersion: 0, grossKg: 2.6, checks: checks() }))).toBe('PHOTO_REQUIRED');
    const issue = await verify(p1, { expectedVersion: 0, grossKg: 2.6, checks: checks(['SEAL_CONDITION']), photoKeys: photo, issueNote: 'Seal torn on one side' });
    expect(issue.statusCode, issue.body).toBe(200);
    expect(data<PackView>(issue).packages[0]).toMatchObject({ status: 'ISSUE', issueNote: 'Seal torn on one side', version: 1 });
    const race = await Promise.all([0, 1].map(() => verify(p2, { expectedVersion: 0, grossKg: 2.55, sealNo: 'SL-1', checks: checks(), photoKeys: photo })));
    expect(race.map(reason).sort()).toEqual(['OK', 'VERSION_CONFLICT']);
    expect((await verify(p1, { expectedVersion: 1, grossKg: 2.6, sealNo: 'SL-2', checks: checks(), photoKeys: photo })).statusCode).toBe(200);
    const kept = data<PackView>(await call(app, 'PUT', `${url}/packages`, admin, { packages: [] }));
    expect(kept.packages.map((p) => p.status)).toEqual(['VERIFIED', 'VERIFIED']);
    expect(kept.readiness).toMatchObject({ allScanned: true, allVerified: true, canComplete: true });

    const runs = await Promise.all([0, 1].map(() => complete()));
    expect(runs.map(reason).sort()).toEqual(['INVALID_STATE', 'OK']);
    const s = await shipment(sid);
    expect(s?.status).toBe('QC');
    expect(s?.qcPassedAt).toBeTruthy();
    expect(s?.packStationId).toBe(station);
    expect((await db().wmsQcCheck.findMany({ where: { shipmentId: sid } })).map((q) => q.result)).toEqual(['PASS']);
    expect((await allocs(sid)).map((a) => a.status)).toEqual(['PACKED']);
    for (const [m, used] of [[M.box, 2], [M.tape, 4]] as const) {
      const { moves } = await ledgerMatches(m);
      expect(moves.filter((x) => x.shipmentId === sid).reduce((n, x) => n + x.qty, 0)).toBe(-used);
    }
    expect((await db().wmsPackage.findMany({ where: { shipmentId: sid } })).every((p) => p.consumedAt !== null)).toBe(true);

    await app.diContainer.resolve('dashboardAlerts').sweep();
    const alerts = await db().wmsAlert.findMany({ where: { warehouseId: W.id, type: 'PACK_MATERIAL', status: 'OPEN' } });
    expect(alerts.map((a) => a.severity).sort()).toEqual(['HIGH', 'HIGH']);

    // D-78 C40
    expect((await call(app, 'POST', `${url}/stage`, admin, { stagingAreaId: randomUUID() })).statusCode).toBe(422);
    expect((await call(app, 'POST', `${url}/stage`, admin, { dispatcherId: randomUUID() })).statusCode).toBe(422);
    const staged = await call(app, 'POST', `${url}/stage`, admin, { dispatcherId: picker, handoverChecks: [{ key: 'SEAL_INTACT', ok: true }] });
    expect(staged.statusCode, staged.body).toBe(200);
    expect(data<{ dispatcher: { id: string }; handoverChecks: unknown[]; stagingArea: unknown }>(staged)).toMatchObject({ dispatcher: { id: picker }, handoverChecks: [{ key: 'SEAL_INTACT', ok: true }], stagingArea: null });
    expect(staged.statusCode, staged.body).toBe(200);
    expect(data<{ status: string }>(staged).status).toBe('READY_TO_DISPATCH');
    const pdf = await call(app, 'GET', `${url}/manifest.pdf`, admin);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect(pdf.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('restock: limits, create ×2 → one, requester cannot approve, receive vs consume ×10 keeps ledger = on hand, reject, cancel, list', async () => {
    const lim = await call(app, 'PATCH', `/wms/fulfilment/pack-materials/${M.tape}/stock`, admin, { warehouseId: W.id, minStock: 10, reorderQty: 50 });
    expect(lim.statusCode, lim.body).toBe(200);
    const stock = data<{ items: { materialId: string; minStock: number; reorderQty: number; status: string; openRequest: unknown }[] }>(
      await call(app, 'GET', `/wms/fulfilment/pack-materials/stock?warehouseId=${W.id}`, admin),
    );
    expect(stock.items.find((i) => i.materialId === M.tape)).toMatchObject({ minStock: 10, reorderQty: 50, openRequest: null });

    const create = (user: string, materialId: string, qty: number) => call(app, 'POST', '/wms/fulfilment/pack-materials/requests', user, { warehouseId: W.id, materialId, qty }, idem());
    const two = await Promise.all([0, 1].map(() => create(admin, M.tape, 60)));
    expect(two.map(reason).sort()).toEqual(['OK', 'RESTOCK_OPEN']);
    const rq = data<Req>(two.find((r) => r.statusCode === 201) ?? two[0]!);
    expect(rq).toMatchObject({ status: 'OPEN' });
    expect(rq.requestNo).toMatch(/^RQ-/);
    const R = (id: string, action: string) => `/wms/fulfilment/pack-materials/requests/${id}/${action}`;
    expect(reason(await call(app, 'POST', R(rq.id, 'approve'), admin, { expectedVersion: rq.version }))).toBe('SAME_USER');
    const approved = await call(app, 'POST', R(rq.id, 'approve'), sup, { expectedVersion: rq.version });
    expect(data<Req>(approved)).toMatchObject({ status: 'APPROVED' });

    const before = await ledgerMatches(M.tape);
    const setup = app.diContainer.resolve('fulfilmentPackingSetup');
    const run = app.diContainer.resolve('runInTransaction');
    const consume = () => run((tx) => setup.consumeInTx(tx, admin, { id: randomUUID(), warehouseId: W.id }, [{ id: randomUUID(), materialId: M.box } as never]));
    const [recv] = await Promise.all([
      call(app, 'POST', R(rq.id, 'receive'), sup, { expectedVersion: data<Req>(approved).version }, idem()),
      ...Array.from({ length: 10 }, consume),
    ]);
    expect(recv.statusCode, recv.body).toBe(200);
    expect(data<Req>(recv)).toMatchObject({ status: 'RECEIVED' });
    const after = await ledgerMatches(M.tape);
    expect(after.onHand - before.onHand).toBe(60 - 10 * 2);
    await ledgerMatches(M.box);

    const r2 = data<Req>(await create(sup, M.box, 10));
    const rej = await call(app, 'POST', R(r2.id, 'reject'), admin, { expectedVersion: r2.version, reason: 'Boxes come with the next delivery' });
    expect(data<Req>(rej)).toMatchObject({ status: 'REJECTED' });
    const r3 = data<Req>(await create(sup, M.box, 10));
    const can = await call(app, 'POST', R(r3.id, 'cancel'), sup, { expectedVersion: r3.version });
    expect(data<Req>(can)).toMatchObject({ status: 'CANCELLED' });
    const page = await call(app, 'GET', `/wms/fulfilment/pack-materials/requests?warehouseId=${W.id}&limit=2`, admin);
    const body = page.json<{ data: Req[]; meta: { nextCursor: string | null } }>();
    expect(body.data.map((r) => r.id)).toEqual([r3.id, r2.id]);
    const next = await call(app, 'GET', `/wms/fulfilment/pack-materials/requests?warehouseId=${W.id}&limit=2&cursor=${body.meta.nextCursor ?? ''}`, admin);
    expect(next.json<{ data: Req[] }>().data.map((r) => r.id)).toEqual([rq.id]);
  });

  it('stations and the material master: code unique ×2 → one, version check, master needs configure for all warehouses, kit holds consumables only', async () => {
    const body = { warehouseId: W.id, code: `PS2-${TAG}`, name: 'Packing station 2' };
    const two = await Promise.all([0, 1].map(() => call(app, 'POST', '/wms/fulfilment/pack-stations', admin, body, idem())));
    expect(two.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const st = data<{ id: string; version: number }>(two.find((r) => r.statusCode === 201) ?? two[0]!);
    expect((await call(app, 'PATCH', `/wms/fulfilment/pack-stations/${st.id}`, admin, { coldCapable: true, expectedVersion: st.version })).statusCode).toBe(200);
    expect(reason(await call(app, 'PATCH', `/wms/fulfilment/pack-stations/${st.id}`, admin, { active: false, expectedVersion: st.version }))).toBe('VERSION_CONFLICT');
    const list = data<{ items: { id: string; coldCapable: boolean }[] }>(await call(app, 'GET', `/wms/fulfilment/pack-stations?warehouseId=${W.id}`, admin));
    expect(list.items.find((i) => i.id === st.id)).toMatchObject({ coldCapable: true });

    const local = staff([], { [W.id]: ['warehouse.configure', 'fulfilment.view'] });
    const denied = await call(app, 'POST', '/wms/fulfilment/pack-materials', local, { code: `IT-LOC-${TAG}`, name: 'Local tape', kind: 'CONSUMABLE' }, idem());
    expect(denied.statusCode).toBe(403);
    const badKit = await call(app, 'POST', '/wms/fulfilment/pack-materials', admin, { code: `IT-BAD-${TAG}`, name: 'Bad kit', kind: 'CONTAINER', packageType: 'BOX', kit: [{ materialId: M.pallet, qty: 1 }] }, idem());
    expect(reason(badKit)).toBe('KIT_INVALID');
  });
});
