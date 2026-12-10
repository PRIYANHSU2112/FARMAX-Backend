import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, errorOf, productFacts, randomCode, staff } from './harness.js';

/** D-74 Phase 2: QR labels — queue, hierarchy, jobs, print, scan, complete, races, BROKEN parents. */
let app: FastifyInstance;
let W = '';
let vendorId = '';
const A = randomUUID();
const B = randomUUID();
const PERMS = [
  'warehouse.view',
  'warehouse.create',
  'warehouse.configure',
  'inventory.view',
  'inventory.configure',
  'inventory.receive',
  'receiving.inspect',
  'receiving.grn',
  'vendors.manage',
  'quality.hold_release',
  'labels.manage',
];
const ops = staff(PERMS);
const lab = staff(PERMS);
const racer = staff(PERMS);
const sup = staff(['inventory.view', 'receiving.variance_approve']);
const idem = () => ({ 'idempotency-key': randomUUID() });
const db = () => app.diContainer.resolve('db');

const facts = (variantId: string, sku: string, barcode: string | null) => ({
  variantId,
  productId: randomUUID(),
  sku,
  barcode,
  productName: `Vaccine ${sku}`,
  variantName: `Vaccine ${sku}`,
  packSize: '1000.000',
  packUnit: 'DOSE',
  isPrescriptionRequired: false,
  temperatureClass: 'AMB',
  shelfLifeMonths: 12,
  isActive: true,
  categoryId: randomUUID(),
  categoryPath: [randomUUID()],
  brandId: randomUUID(),
  brandName: 'Venky',
  hsnCode: '3002',
  gstRate: '5.00',
  weightGrams: 100,
  minOrderQty: 1,
  maxOrderQty: null,
  version: 1,
});

interface Detail { id: string; version: number }
const receive = async (variantId: string, batchNo: string, countedQty: number) => {
  const s = await call(app, 'POST', '/wms/receiving', ops, { warehouseId: W, restockRequestId: null, vendorId });
  expect(s.statusCode, s.body).toBe(201);
  const id = data<Detail>(s).id;
  expect((await call(app, 'PUT', `/wms/receiving/${id}/challan`, ops, { challanNo: `DC-${randomUUID().slice(0, 6)}`, challanDate: '2026-12-08' })).statusCode).toBe(200);
  const v = data<Detail>(await call(app, 'GET', `/wms/receiving/${id}`, ops)).version;
  const ln = await call(app, 'PUT', `/wms/receiving/${id}/lines`, ops, {
    expectedVersion: v,
    lines: [{ variantId, batchNo, expiryDate: '2027-06-30', countedQty, damagedQty: 0 }],
  });
  expect(ln.statusCode, ln.body).toBe(200);
  const c = await call(app, 'POST', `/wms/receiving/${id}/confirm`, ops, undefined, idem());
  expect(c.statusCode, c.body).toBe(200);
  return { rcv: id, receiptId: data<{ cns: { receiptId: string }[] }>(c).cns[0]?.receiptId ?? '' };
};

const grn = async (rcv: string) => {
  const lines = data<{ lines: { receiptId: string; lineNo: number; qcHoldQty: number }[] }>(
    await call(app, 'GET', `/wms/receiving/${rcv}/inspection`, ops),
  ).lines;
  const d = await call(app, 'POST', `/wms/receiving/${rcv}/inspection/decide`, ops, {
    lines: lines.map((l) => ({ receiptId: l.receiptId, lineNo: l.lineNo, acceptedQty: l.qcHoldQty, holdQty: 0 })),
  });
  expect(d.statusCode, d.body).toBe(200);
  const vars = data<{ id: string; version: number; status: string }[]>(
    await call(app, 'GET', `/wms/receiving/variances?receivingId=${rcv}&warehouseId=${W}`, ops),
  );
  for (const v of vars.filter((x) => x.status === 'OPEN')) {
    expect((await call(app, 'PATCH', `/wms/receiving/variances/${v.id}`, ops, { expectedVersion: v.version, reasonCode: 'UNPLANNED_OK' })).statusCode).toBe(200);
    expect((await call(app, 'POST', `/wms/receiving/variances/${v.id}/submit`, ops)).statusCode).toBe(200);
    const ok = await call(app, 'POST', `/admin/wms/receiving/variances/${v.id}/approve`, sup, {});
    expect(ok.statusCode, ok.body).toBe(200);
  }
  const g = await call(app, 'POST', `/wms/receiving/${rcv}/grn`, ops, undefined, idem());
  expect(g.statusCode, g.body).toBe(200);
};

interface Job { id: string; jobNo: string; status: string; labelCount: number; counts: Record<string, number>; progress: { labels: number; printed: number; verified: number } }
interface PrintJob { id: string; total: number; printed: number; status: string }

describe.skipIf(DB_URL === undefined)('D-74 QR labels against Postgres', () => {
  let receiptId = '';
  let rcv = '';
  let job: Job;
  let batchId = '';

  beforeAll(async () => {
    app = await buildTestApp();
    await db().wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    await db().wmsApprovalRule.deleteMany({});
    productFacts.set(A, facts(A, `LA-${A.slice(0, 4)}`, '8901234567890'));
    productFacts.set(B, facts(B, `LB-${B.slice(0, 4)}`, null));
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', ops, {
        code: randomCode('lbl'),
        name: 'IT Label Hub',
        type: 'DEPOT',
        addressLine: 'Plot 9, Auto Nagar',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: '534007',
        temperatureClasses: ['AMB'],
      }),
    ).id;
    await db().wmsWarehouse.update({ where: { id: W }, data: { status: 'ACTIVE' } });
    vendorId = data<{ id: string }>(
      await call(app, 'POST', '/admin/wms/vendors', ops, { code: randomCode('V').slice(0, 20), name: 'Venky Vaccines', defaultOwnership: 'FARMX' }),
    ).id;
    ({ rcv, receiptId } = await receive(A, `LBA-${A.slice(0, 4)}`, 100));
  });

  afterAll(async () => {
    await db().wmsWarehouse.update({ where: { id: W }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('CN confirm puts the CN in the label queue; hierarchy + preview count labels per level', async () => {
    const q = data<{ receiptId: string; labelStatus: string; totalQty: number; lines: { lineNo: number; qty: number }[] }[]>(
      await call(app, 'GET', `/wms/labels/queue?warehouseId=${W}`, lab),
    );
    expect(q.find((x) => x.receiptId === receiptId)).toMatchObject({ labelStatus: 'PENDING', totalQty: 100, lines: [{ lineNo: 1, qty: 100 }] });
    const c = data<{ version: number }>(await call(app, 'GET', `/wms/labels/consignments/${receiptId}`, lab));
    const levels = [{ level: 'CARTON' }, { level: 'CASE', qtyPerParent: 4 }, { level: 'UNIT', qtyPerParent: 12 }];
    const h = await call(app, 'PUT', `/wms/labels/consignments/${receiptId}/hierarchy`, lab, { expectedVersion: c.version, lines: [{ lineNo: 1, levels }] });
    expect(h.statusCode, h.body).toBe(200);
    const bad = await call(app, 'PUT', `/wms/labels/consignments/${receiptId}/hierarchy`, lab, { expectedVersion: c.version, lines: [{ lineNo: 1, levels }] });
    expect(errorOf(bad).details).toMatchObject({ reason: 'VERSION_CONFLICT' });
    const p = data<{ counts: Record<string, number>; labelCount: number; async: boolean }>(
      await call(app, 'POST', '/wms/labels/jobs/preview', lab, { receiptId, lineNo: 1 }),
    );
    expect(p).toMatchObject({ counts: { CARTON: 3, CASE: 9, UNIT: 100 }, labelCount: 112, async: false });
  });

  it('label job twice in parallel → one job, the other 409 QR_ALREADY_GENERATED; same key replays', async () => {
    const keys = [idem(), idem()];
    const res = await Promise.all(keys.map((k) => call(app, 'POST', '/wms/labels/jobs', lab, { receiptId, lineNo: 1 }, k)));
    const won = res.find((r) => r.statusCode === 201);
    expect(won, res.map((r) => r.body).join('\n')).toBeDefined();
    const lost = res.find((r) => r.statusCode === 409);
    expect(errorOf(lost!).details).toMatchObject({ reason: 'QR_ALREADY_GENERATED' });
    job = data<Job>(won!);
    expect(job).toMatchObject({ status: 'GENERATED', labelCount: 112, counts: { CARTON: 3, CASE: 9, UNIT: 100 } });
    const again = await call(app, 'POST', '/wms/labels/jobs', lab, { receiptId, lineNo: 1 }, keys[res.indexOf(won!)]);
    expect(data<Job>(again).id).toBe(job.id);
    // The batch is serialized: unit QR count = stock, all 100 carry the job and a case.
    batchId = (await db().wmsLabelJob.findUniqueOrThrow({ where: { id: job.id } })).batchId;
    expect((await db().wmsBatch.findUniqueOrThrow({ where: { id: batchId } })).serialized).toBe(true);
    const units = await db().wmsStockUnit.findMany({ where: { batchId } });
    expect(units).toHaveLength(100);
    expect(units.every((u) => u.labelJobId === job.id && u.parentCode?.startsWith(`CS-${job.jobNo}-`) === true)).toBe(true);
    const cases = await db().wmsLabel.findMany({ where: { jobId: job.id, level: 'CASE' }, orderBy: { seq: 'asc' } });
    expect(cases.map((c) => c.unitCount)).toEqual([12, 12, 12, 12, 12, 12, 12, 12, 4]);
    expect(cases.at(-1)?.parentCode).toBe(`CT-${job.jobNo}-0003`);
    const q = data<{ receiptId: string; labelStatus: string }[]>(await call(app, 'GET', `/wms/labels/queue?warehouseId=${W}&status=IN_PROGRESS`, lab));
    expect(q.some((x) => x.receiptId === receiptId)).toBe(true);
  });

  it('labels list: parents first then units, cursor + facets', async () => {
    const first = await call(app, 'GET', `/wms/labels?jobId=${job.id}&limit=10&facets=true`, lab);
    const body = JSON.parse(first.body) as { data: { code: string; level: string; gs1: string | null }[]; meta: { nextCursor: string | null; facets: { level: Record<string, number> } } };
    expect(body.data[0]?.level).toBe('CARTON');
    expect(body.meta.facets.level).toMatchObject({ CARTON: 3, CASE: 9, UNIT: 100 });
    const seen = new Set(body.data.map((x) => x.code));
    let cursor: string | null = body.meta.nextCursor;
    while (cursor !== null) {
      const page = JSON.parse((await call(app, 'GET', `/wms/labels?jobId=${job.id}&limit=50&cursor=${cursor}`, lab)).body) as typeof body;
      for (const x of page.data) seen.add(x.code);
      cursor = page.meta.nextCursor;
    }
    expect(seen.size).toBe(112);
    const unit = data<{ gs1: string }[]>(await call(app, 'GET', `/wms/labels?jobId=${job.id}&level=UNIT&limit=1`, lab))[0];
    expect(unit?.gs1).toMatch(/^\(01\)08901234567890\(10\)LBA-/);
  });

  let printJob: PrintJob;
  it('print job: all 112 once (second call 409), PDF + ZPL files, monotonic progress → DONE', async () => {
    const p = await call(app, 'POST', '/wms/labels/print-jobs', lab, { warehouseId: W, labelJobId: job.id, format: 'ZPL' });
    expect(p.statusCode, p.body).toBe(201);
    printJob = data<PrintJob>(p);
    expect(printJob.total).toBe(112);
    const again = await call(app, 'POST', '/wms/labels/print-jobs', lab, { warehouseId: W, labelJobId: job.id });
    expect(errorOf(again).details).toMatchObject({ reason: 'NOTHING_TO_PRINT' });
    const zpl = await call(app, 'GET', `/wms/labels/print-jobs/${printJob.id}/file`, lab);
    expect(zpl.body.match(/\^XA/g)).toHaveLength(112);
    const pdf = await call(app, 'GET', `/wms/labels/print-jobs/${printJob.id}/file?format=pdf&from=100`, lab);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    const half = await call(app, 'POST', `/wms/labels/print-jobs/${printJob.id}/progress`, lab, { sent: 60, printed: 50 });
    expect(data<PrintJob>(half)).toMatchObject({ printed: 50, status: 'PRINTING' });
    expect((await call(app, 'POST', `/wms/labels/print-jobs/${printJob.id}/progress`, lab, { sent: 60, printed: 40 })).statusCode).toBe(422);
    const paper = await call(app, 'POST', `/wms/labels/print-jobs/${printJob.id}/progress`, lab, { sent: 70, printed: 60, error: 'PAPER_OUT' });
    expect(data<PrintJob>(paper).status).toBe('FAILED');
    expect((await call(app, 'POST', `/wms/labels/print-jobs/${printJob.id}/retry`, lab)).statusCode).toBe(200);
    const done = await call(app, 'POST', `/wms/labels/print-jobs/${printJob.id}/progress`, lab, { sent: 112, printed: 112 });
    expect(data<PrintJob>(done).status).toBe('DONE');
    expect(await db().wmsStockUnit.count({ where: { labelJobId: job.id, printStatus: 'PRINTED' } })).toBe(100);
  });

  it('reprint ×20 in parallel → printCount +20 (no lost update); cancel after print → 409', async () => {
    const code = (await db().wmsStockUnit.findFirstOrThrow({ where: { labelJobId: job.id }, orderBy: { seq: 'asc' } })).qrCode;
    const res = await Promise.all(
      Array.from({ length: 20 }, () => call(app, 'POST', `/wms/labels/${code}/reprint`, racer, { reason: 'Smudged in the printer' })),
    );
    expect(res.filter((r) => r.statusCode === 201), res.map((r) => r.body).join('\n')).toHaveLength(20);
    expect((await db().wmsStockUnit.findUniqueOrThrow({ where: { qrCode: code } })).printCount).toBe(21);
    const h = data<{ prints: { reprint: boolean }[] }>(await call(app, 'GET', `/wms/labels/${code}/history`, lab));
    expect(h.prints.filter((p) => p.reprint)).toHaveLength(20);
    const c = await call(app, 'POST', `/wms/labels/jobs/${job.id}/cancel`, lab, { reason: 'Wrong hierarchy picked' });
    expect(errorOf(c).details).toMatchObject({ reason: 'LABELS_PRINTED' });
  });

  it('scan verify: carton verifies its tree; unknown / wrong CN are INVALID; complete once all verified', async () => {
    const before = data<{ canComplete: boolean; blockers: { code: string }[] }>(
      await call(app, 'GET', `/wms/labels/consignments/${receiptId}/completion`, lab),
    );
    expect(before.canComplete).toBe(false);
    expect(before.blockers.map((b) => b.code)).toContain('UNVERIFIED');
    const early = await call(app, 'POST', `/wms/labels/consignments/${receiptId}/complete`, lab);
    expect(errorOf(early).details).toMatchObject({ reason: 'LABELS_INCOMPLETE' });
    const nf = data<{ result: string; reason: string }>(await call(app, 'POST', '/wms/labels/scan', lab, { warehouseId: W, code: 'FX-NOPE-0001' }));
    expect(nf).toMatchObject({ result: 'INVALID', reason: 'NOT_FOUND' });
    const wrong = data<{ result: string; reason: string }>(
      await call(app, 'POST', '/wms/labels/scan', lab, { warehouseId: W, code: `CT-${job.jobNo}-0001`, expectedReceiptId: randomUUID() }),
    );
    expect(wrong).toMatchObject({ result: 'INVALID', reason: 'WRONG_CONSIGNMENT' });
    for (const n of [1, 2, 3]) {
      const s = data<{ result: string }>(
        await call(app, 'POST', '/wms/labels/scan', lab, { warehouseId: W, code: `CT-${job.jobNo}-000${n}`, expectedReceiptId: receiptId }),
      );
      expect(s.result).toBe('VERIFIED');
    }
    expect(await db().wmsStockUnit.count({ where: { labelJobId: job.id, scanStatus: 'VERIFIED' } })).toBe(100);
    const ok = await call(app, 'POST', `/wms/labels/consignments/${receiptId}/complete`, lab);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(data<{ status: string; totals: { labels: number; verified: number } }>(ok)).toMatchObject({ status: 'COMPLETED', totals: { labels: 112, verified: 112 } });
  });

  it('relabel: WRONG_DATA on a carton → new code, old REPLACED, cases re-pointed; unit identity fixed', async () => {
    const old = `CT-${job.jobNo}-0003`;
    const r = await call(app, 'POST', `/wms/labels/${old}/relabel`, lab, { reasonCode: 'WRONG_DATA', remarks: 'Expiry printed wrong' });
    expect(r.statusCode, r.body).toBe(201);
    expect((await db().wmsLabel.findUniqueOrThrow({ where: { code: old } })).status).toBe('REPLACED');
    expect(await db().wmsLabel.count({ where: { parentCode: `${old}-R1` } })).toBe(1);
    const scanOld = data<{ reason: string }>(await call(app, 'POST', '/wms/labels/scan', lab, { warehouseId: W, code: old }));
    expect(scanOld.reason).toBe('REPLACED');
    const unit = (await db().wmsStockUnit.findFirstOrThrow({ where: { labelJobId: job.id } })).qrCode;
    const u = await call(app, 'POST', `/wms/labels/${unit}/relabel`, lab, { reasonCode: 'WRONG_DATA', remarks: 'Unit label is wrong' });
    expect(errorOf(u).details).toMatchObject({ reason: 'UNIT_IDENTITY_FIXED' });
    const damaged = await call(app, 'POST', `/wms/labels/${unit}/relabel`, lab, { reasonCode: 'DAMAGED', remarks: 'Torn label on the vial' });
    expect(damaged.statusCode, damaged.body).toBe(201);
  });

  it('a partial move breaks the case + carton (scan INVALID BROKEN, parentUnits 422); intact ones still resolve', async () => {
    await grn(rcv);
    const rel = await call(app, 'POST', '/wms/stock/quality/release', ops, { warehouseId: W, batchId, qty: 5, reason: 'IT partial release' });
    expect(rel.statusCode, rel.body).toBe(200);
    const status = async (code: string) => (await db().wmsLabel.findUniqueOrThrow({ where: { code } })).status;
    expect(await status(`CS-${job.jobNo}-0001`)).toBe('BROKEN');
    expect(await status(`CT-${job.jobNo}-0001`)).toBe('BROKEN');
    expect(await status(`CS-${job.jobNo}-0002`)).toBe('ACTIVE');
    expect(await status(`CT-${job.jobNo}-0002`)).toBe('ACTIVE');
    const s = data<{ result: string; reason: string }>(await call(app, 'POST', '/wms/labels/scan', lab, { warehouseId: W, code: `CS-${job.jobNo}-0001` }));
    expect(s).toMatchObject({ result: 'INVALID', reason: 'BROKEN' });
    const labels = app.diContainer.resolve('labelsService');
    await expect(labels.parentUnits(`CS-${job.jobNo}-0001`)).rejects.toMatchObject({ statusCode: 422 });
    expect((await labels.parentUnits(`CS-${job.jobNo}-0002`))?.units).toHaveLength(12);
    const res = data<{ kind: string; units: number }>(await call(app, 'GET', `/wms/labels/resolve?code=CT-${job.jobNo}-0002`, lab));
    expect(res).toMatchObject({ kind: 'PARENT_LABEL', units: 48 });
    const unit = data<{ parentCode: string; cnNo: string; history: unknown[] }>(
      await call(app, 'GET', `/wms/stock/units/${(await db().wmsStockUnit.findFirstOrThrow({ where: { parentCode: `CS-${job.jobNo}-0002` } })).qrCode}`, lab),
    );
    expect(unit.parentCode).toBe(`CS-${job.jobNo}-0002`);
    expect(unit.cnNo).toMatch(/^CN-/);
    expect(unit.history.length).toBeGreaterThan(0);
  });

  it('vendor barcode map: one ACTIVE per barcode, resolves, feeds receiving scans; retire', async () => {
    const vb = `VB-${randomUUID().slice(0, 8)}`;
    const m = await call(app, 'POST', '/wms/labels/barcode-maps', lab, { vendorBarcode: vb, variantId: B, vendorId });
    expect(m.statusCode, m.body).toBe(201);
    const dup = await call(app, 'POST', '/wms/labels/barcode-maps', lab, { vendorBarcode: vb, variantId: A });
    expect(errorOf(dup).details).toMatchObject({ reason: 'BARCODE_MAPPED' });
    expect(data<{ kind: string; variantId: string }>(await call(app, 'GET', `/wms/labels/resolve?code=${vb}`, lab))).toMatchObject({ kind: 'VENDOR_BARCODE', variantId: B });
    const map = data<{ id: string; version: number }>(m);
    const rt = await call(app, 'POST', `/wms/labels/barcode-maps/${map.id}/retire`, lab, { expectedVersion: map.version, reason: 'Vendor changed packaging' });
    expect(data<{ status: string }>(rt).status).toBe('RETIRED');
    expect((await call(app, 'GET', `/wms/labels/resolve?code=${vb}`, lab)).statusCode).toBe(404);
  });

  it('> 500 labels → 202 GENERATING, runs off the request, ends GENERATED; receiving void refused once labelled', async () => {
    const big = await receive(B, `LBB-${B.slice(0, 4)}`, 600);
    const r = await call(app, 'POST', '/wms/labels/jobs', lab, { receiptId: big.receiptId, lineNo: 1 }, idem());
    expect(r.statusCode, r.body).toBe(202);
    const id = data<Job>(r).id;
    let j = data<Job>(r);
    for (let i = 0; i < 50 && j.status === 'GENERATING'; i++) {
      await new Promise((ok) => setTimeout(ok, 100));
      j = data<Job>(await call(app, 'GET', `/wms/labels/jobs/${id}`, lab));
    }
    expect(j).toMatchObject({ status: 'GENERATED', labelCount: 600 });
    const v = await call(app, 'POST', `/wms/receiving/${big.rcv}/void`, ops, { reason: 'Wrong vendor on the challan' });
    expect(errorOf(v).details).toMatchObject({ reason: 'STOCK_ALREADY_MOVED' });
    const c = await call(app, 'POST', `/wms/labels/jobs/${id}/cancel`, lab, { reason: 'Void the receiving' });
    expect(data<Job>(c).status).toBe('CANCELLED');
    expect(await db().wmsStockUnit.count({ where: { labelJobId: id } })).toBe(0);
    // The batch keeps its unit QR (serialization is permanent), so the CN still counts as moved.
    const v2 = await call(app, 'POST', `/wms/receiving/${big.rcv}/void`, ops, { reason: 'Wrong vendor on the challan' });
    expect(errorOf(v2).details).toMatchObject({ reason: 'STOCK_ALREADY_MOVED' });
  });
});
