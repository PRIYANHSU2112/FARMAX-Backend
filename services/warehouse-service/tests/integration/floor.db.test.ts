import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, errorOf, productFacts, randomCode, staff } from './harness.js';

/** D-74 Phase 3: put-away, override approvals, unit claims, moves, storage grid, quality check. */
let app: FastifyInstance;
let W = '';
let vendorId = '';
const A = randomUUID();
const PERMS = [
  'warehouse.view',
  'warehouse.create',
  'warehouse.configure',
  'inventory.view',
  'inventory.configure',
  'inventory.receive',
  'inventory.exception_raise',
  'receiving.inspect',
  'receiving.grn',
  'vendors.manage',
  'quality.hold_release',
  'quality.hold_create',
  'putaway.assign',
  'putaway.approve',
  'floor.move',
];
const ops = staff(PERMS);
const sup = staff(['inventory.view', 'receiving.variance_approve', 'putaway.approve']);
const idem = () => ({ 'idempotency-key': randomUUID() });
const db = () => app.diContainer.resolve('db');

interface Detail { id: string; version: number }
interface Task {
  id: string;
  taskNo: string;
  status: string;
  qty: number;
  scannedQty: number;
  stepLabel: string;
  receiptId: string;
  allocatedBin: { id: string; code: string | null } | null;
  usedAlternate: boolean;
  version: number;
  batch: { id: string; batchNo: string | null };
}

const receive = async (batchNo: string, countedQty: number) => {
  const s = await call(app, 'POST', '/wms/receiving', ops, { warehouseId: W, restockRequestId: null, vendorId });
  expect(s.statusCode, s.body).toBe(201);
  const id = data<Detail>(s).id;
  expect((await call(app, 'PUT', `/wms/receiving/${id}/challan`, ops, { challanNo: `DC-${randomUUID().slice(0, 6)}`, challanDate: '2026-12-08' })).statusCode).toBe(200);
  const v = data<Detail>(await call(app, 'GET', `/wms/receiving/${id}`, ops)).version;
  const ln = await call(app, 'PUT', `/wms/receiving/${id}/lines`, ops, {
    expectedVersion: v,
    lines: [{ variantId: A, batchNo, expiryDate: '2027-06-30', countedQty, damagedQty: 0 }],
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
    expect((await call(app, 'POST', `/admin/wms/receiving/variances/${v.id}/approve`, sup, {})).statusCode).toBe(200);
  }
  const g = await call(app, 'POST', `/wms/receiving/${rcv}/grn`, ops, undefined, idem());
  expect(g.statusCode, g.body).toBe(200);
};

const taskOf = async (receiptId: string): Promise<Task> => {
  const rows = data<Task[]>(await call(app, 'GET', `/wms/putaway/tasks?warehouseId=${W}&receiptId=${receiptId}`, ops));
  expect(rows).toHaveLength(1);
  return rows[0]!;
};
const startAndScan = async (t: Task, code: string) => {
  expect((await call(app, 'POST', `/wms/putaway/tasks/${t.id}/start`, ops)).statusCode).toBe(200);
  const s = await call(app, 'POST', `/wms/putaway/tasks/${t.id}/scan`, ops, { code, method: 'SCAN' });
  expect(s.statusCode, s.body).toBe(200);
};
const position = (batchId: string, binId: string | null) =>
  db().wmsStockPosition.findFirst({ where: { warehouseId: W, batchId, binId } });

describe.skipIf(DB_URL === undefined)('D-74 floor (put-away, moves, storage) against Postgres', () => {
  const bin = { R1: '', R2: '', R3: '' };
  let t1: Task;
  let t2: Task;
  let won: Task;
  let lost: Task;
  let receiptU: string[] = [];
  let pendingRcv = '';

  beforeAll(async () => {
    app = await buildTestApp();
    await db().wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    await db().wmsApprovalRule.deleteMany({});
    productFacts.set(A, {
      variantId: A,
      productId: randomUUID(),
      sku: `FL-${A.slice(0, 4)}`,
      barcode: null,
      productName: 'Layer feed premix',
      variantName: '25 kg',
      packSize: '25.000',
      packUnit: 'KG',
      isPrescriptionRequired: false,
      temperatureClass: 'AMB',
      shelfLifeMonths: 12,
      isActive: true,
      categoryId: randomUUID(),
      categoryPath: [randomUUID()],
      brandId: randomUUID(),
      brandName: 'Venky',
      hsnCode: '2309',
      gstRate: '5.00',
      weightGrams: 100,
      minOrderQty: 1,
      maxOrderQty: null,
      version: 1,
    });
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', ops, {
        code: randomCode('flr'),
        name: 'IT Floor Hub',
        type: 'DEPOT',
        addressLine: 'Plot 4, Auto Nagar',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: '534007',
        temperatureClasses: ['AMB'],
      }),
    ).id;
    await db().wmsWarehouse.update({ where: { id: W }, data: { status: 'ACTIVE' } });
    const zone = data<{ id: string }>(
      await call(app, 'POST', `/admin/warehouses/${W}/zones`, ops, { code: 'A', name: 'Ambient', temperatureClass: 'AMB' }),
    );
    const rack = data<{ id: string }>(
      await call(app, 'POST', `/admin/warehouses/${W}/zones/${zone.id}/racks`, ops, { maxWeightKg: 9000, volumeM3: 30 }),
    );
    const made = await call(app, 'POST', `/admin/warehouses/${W}/racks/${rack.id}/bins`, ops, {
      bins: ['R1', 'R2', 'R3'].map((code) => ({ code, maxWeightKg: 3000, volumeM3: 10, maxUnits: 500 })),
    });
    expect(made.statusCode, made.body).toBe(201);
    for (const b of data<{ id: string; code: keyof typeof bin }[]>(made)) bin[b.code] = b.id;
    vendorId = data<{ id: string }>(
      await call(app, 'POST', '/admin/wms/vendors', ops, { code: randomCode('V').slice(0, 20), name: 'Venky Feeds', defaultOwnership: 'FARMX' }),
    ).id;
  });

  afterAll(async () => {
    await db().wmsWarehouse.update({ where: { id: W }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('GRN creates one put-away task per CN line (no labels needed); the list and summary show it', async () => {
    const l1 = await receive('FL-ONE', 300);
    const l2 = await receive('FL-TWO', 300);
    for (const r of [l1, l2]) await grn(r.rcv);
    t1 = await taskOf(l1.receiptId);
    t2 = await taskOf(l2.receiptId);
    expect(t1).toMatchObject({ status: 'OPEN', qty: 300, scannedQty: 0, stepLabel: 'Ready to scan' });
    expect(t1.taskNo).toMatch(/^PA-\d{4}-\d{4}$/);
    const sum = data<{ awaiting: number }>(await call(app, 'GET', `/wms/putaway/tasks/summary?warehouseId=${W}`, ops));
    expect(sum.awaiting).toBeGreaterThanOrEqual(2);
    // GRN again would not duplicate: the manual create of the same line → 409.
    const dup = await call(app, 'POST', '/wms/putaway/tasks', ops, { receiptId: l1.receiptId, lineNo: 1 });
    expect(errorOf(dup).details).toMatchObject({ reason: 'PUTAWAY_EXISTS' });
  });

  it('2 × 300 into a 500-unit bin in parallel → one allocation, the other 409 INSUFFICIENT_CAPACITY', async () => {
    await startAndScan(t1, 'FL-ONE');
    await startAndScan(t2, 'FL-TWO');
    const s = data<{ bin: { id: string; code: string }; required: number; remainingAfter: number }>(
      await call(app, 'POST', `/wms/putaway/tasks/${t1.id}/suggest`, ops),
    );
    expect(s).toMatchObject({ bin: { id: bin.R1 }, required: 300, remainingAfter: 200 });
    const res = await Promise.all(
      [t1, t2].map((t) => call(app, 'POST', `/wms/putaway/tasks/${t.id}/allocate`, ops, { binId: bin.R1 })),
    );
    const ok = res.filter((r) => r.statusCode === 200);
    const bad = res.filter((r) => r.statusCode === 409);
    expect(ok, res.map((r) => r.body).join('\n')).toHaveLength(1);
    expect(errorOf(bad[0]!).details).toMatchObject({ reason: 'INSUFFICIENT_CAPACITY' });
    won = data<Task>(ok[0]!);
    lost = won.id === t1.id ? t2 : t1;
    expect(won.allocatedBin?.id).toBe(bin.R1);
    // The open allocation shows on the bin as incoming.
    expect(data<{ incoming: number; state: string }>(await call(app, 'GET', `/wms/storage/bins/${bin.R1}`, ops))).toMatchObject({
      incoming: 300,
      state: 'RESERVED',
    });
  });

  it('verify bin (wrong → 422 BIN_MISMATCH) then confirm; a replay with the same key changes nothing', async () => {
    const wrong = await call(app, 'POST', `/wms/putaway/tasks/${won.id}/verify-bin`, ops, { binCode: 'R2', method: 'SCAN' });
    expect(wrong.statusCode).toBe(422);
    expect(errorOf(wrong).details).toMatchObject({ reason: 'BIN_MISMATCH' });
    const v = await call(app, 'POST', `/wms/putaway/tasks/${won.id}/verify-bin`, ops, { binCode: 'R1', method: 'SCAN' });
    expect(v.statusCode, v.body).toBe(200);
    const ver = data<Task>(await call(app, 'GET', `/wms/putaway/tasks/${won.id}`, ops)).version;
    const key = idem();
    const c = await call(app, 'POST', `/wms/putaway/tasks/${won.id}/confirm`, ops, { expectedVersion: ver, confirmedChecks: true }, key);
    expect(c.statusCode, c.body).toBe(200);
    expect(data(c)).toMatchObject({ status: 'DONE', binCode: 'R1', qty: 300, qualityStatus: 'QC_HOLD', usedAlternate: false });
    const again = await call(app, 'POST', `/wms/putaway/tasks/${won.id}/confirm`, ops, { expectedVersion: ver, confirmedChecks: true }, key);
    expect(data(again)).toMatchObject({ status: 'DONE', qty: 300 });
    expect((await position(won.batch.id, bin.R1))?.qcHold).toBe(300);
    expect((await position(won.batch.id, null))?.qcHold ?? 0).toBe(0);
    const mv = await db().wmsStockMovement.findMany({ where: { refNo: won.taskNo } });
    expect(mv.length).toBeGreaterThan(0);
    expect(mv.every((m) => m.refType === 'PUTAWAY')).toBe(true);
    expect(mv.some((m) => m.binId === bin.R1)).toBe(true);
    // D-74 01.08 dock-to-stock: one put-away counted on the warehouse's daily row (idempotent replay adds none).
    const daily = await db().wmsFulfilmentDaily.findMany({ where: { warehouseId: W } });
    expect(daily.reduce((a, d) => a + d.dockToStockCount, 0)).toBe(1);
  });

  it('D-78: queue search / GRN filter / page + total; due time + note; summary completed + exceptions; bin rows carry GRN', async () => {
    const receipt = await db().wmsReceipt.findUniqueOrThrow({ where: { id: (await db().wmsFloorTask.findUniqueOrThrow({ where: { id: lost.id } })).receiptId ?? '' } });
    interface Row { id: string; grnNo: string | null; dueAt: string | null; overdue: boolean; note: string | null; version: number }
    const list = async (qs: string) =>
      JSON.parse((await call(app, 'GET', `/wms/putaway/tasks?warehouseId=${W}&${qs}`, ops)).body) as { data: Row[]; meta: { total?: number; nextCursor: string | null } };
    const all = await list('q=PA-&page=1&limit=1');
    expect(all.meta.total).toBe(2);
    expect(all.data).toHaveLength(1);
    expect(all.meta.nextCursor).toBeNull();
    const byGrn = await list(`grnNo=${receipt.grnNo ?? ''}`);
    expect(byGrn.data.map((t) => t.id)).toEqual([lost.id]);
    expect(byGrn.data[0]?.grnNo).toBe(receipt.grnNo);
    expect((await list('grnNo=GRN-0000-0000&page=1')).meta.total).toBe(0);
    expect((await list('q=ZZ-')).data).toHaveLength(0);
    expect((await call(app, 'GET', `/wms/putaway/tasks?warehouseId=${W}&page=1&cursor=x`, ops)).statusCode).toBe(422);

    const v = byGrn.data[0]?.version ?? 0;
    const due = new Date(Date.now() - 3_600_000).toISOString();
    const patched = await call(app, 'PATCH', `/wms/putaway/tasks/${lost.id}`, ops, { expectedVersion: v, dueAt: due, note: 'Before the cold truck' });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(data<Row>(patched)).toMatchObject({ dueAt: due, overdue: true, note: 'Before the cold truck' });
    expect((await call(app, 'PATCH', `/wms/putaway/tasks/${lost.id}`, ops, { expectedVersion: v, note: 'stale' })).statusCode).toBe(409);
    const sum = data<{ completed: number; exceptions: number; delta: { previous: number; changePct: number | null; basis: string } }>(
      await call(app, 'GET', `/wms/putaway/tasks/summary?warehouseId=${W}`, ops),
    );
    expect(sum).toMatchObject({ completed: 1, exceptions: 1, delta: { previous: 0, changePct: null, basis: 'YESTERDAY' } });
    const cleared = await call(app, 'PATCH', `/wms/putaway/tasks/${lost.id}`, ops, { expectedVersion: data<Row>(patched).version, dueAt: null, note: null });
    expect(data<Row>(cleared)).toMatchObject({ dueAt: null, overdue: false, note: null });

    const wonReceipt = await db().wmsReceipt.findUniqueOrThrow({ where: { id: (await db().wmsFloorTask.findUniqueOrThrow({ where: { id: won.id } })).receiptId ?? '' } });
    const binView = data<{ stock: { cnNo: string | null; grnNo: string | null; asnNo: string | null }[] }>(await call(app, 'GET', `/wms/storage/bins/${bin.R1}`, ops));
    expect(binView.stock[0]).toMatchObject({ cnNo: wonReceipt.cnNo, grnNo: wonReceipt.grnNo, asnNo: null });
  });

  it('capacity below current use → 409 BELOW_CURRENT_USE; stale version → 409', async () => {
    const cap = data<{ version: number; units: { used: number } }>(await call(app, 'GET', `/wms/storage/bins/${bin.R1}/capacity`, ops));
    expect(cap.units.used).toBe(300);
    const low = await call(app, 'PATCH', `/wms/storage/bins/${bin.R1}/capacity`, ops, { maxUnits: 200, expectedVersion: cap.version });
    expect(errorOf(low).details).toMatchObject({ reason: 'BELOW_CURRENT_USE' });
    const okCap = await call(app, 'PATCH', `/wms/storage/bins/${bin.R1}/capacity`, ops, { maxUnits: 450, expectedVersion: cap.version });
    expect(okCap.statusCode, okCap.body).toBe(200);
    const stale = await call(app, 'PATCH', `/wms/storage/bins/${bin.R1}/capacity`, ops, { maxUnits: 500, expectedVersion: cap.version });
    expect(stale.statusCode).toBe(409);
  });

  it('another bin needs an override: maker cannot approve (403), reject clears it, approve allocates', async () => {
    const top = data<{ bin: { id: string } }>(await call(app, 'POST', `/wms/putaway/tasks/${lost.id}/suggest`, ops));
    expect(top.bin.id).toBe(bin.R2);
    const need = await call(app, 'POST', `/wms/putaway/tasks/${lost.id}/allocate`, ops, { binId: bin.R3 });
    expect(errorOf(need).details).toMatchObject({ reason: 'APPROVAL_REQUIRED', suggestedBinId: bin.R2 });
    const ask = async () => {
      const r = await call(app, 'POST', `/wms/putaway/tasks/${lost.id}/approvals`, ops, { type: 'OVERRIDE', binId: bin.R3, reasonCode: 'CLOSER_BIN' });
      expect(r.statusCode, r.body).toBe(201);
      return data<{ id: string; approvalNo: string; status: string }>(r);
    };
    const a1 = await ask();
    expect(a1).toMatchObject({ status: 'PENDING' });
    expect(a1.approvalNo).toMatch(/^OVR-/);
    expect((await call(app, 'POST', `/wms/putaway/approvals/${a1.id}/approve`, ops, {})).statusCode).toBe(403);
    const rej = await call(app, 'POST', `/wms/putaway/approvals/${a1.id}/reject`, sup, { note: 'Use the suggested bin' });
    expect(rej.statusCode, rej.body).toBe(200);
    expect(data<Task>(await call(app, 'GET', `/wms/putaway/tasks/${lost.id}`, ops))).toMatchObject({ status: 'IN_PROGRESS', allocatedBin: null });
    const a2 = await ask();
    const twice = await Promise.all([
      call(app, 'POST', `/wms/putaway/approvals/${a2.id}/approve`, sup, {}),
      call(app, 'POST', `/wms/putaway/approvals/${a2.id}/approve`, sup, {}),
    ]);
    expect(twice.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(data<Task>(await call(app, 'GET', `/wms/putaway/tasks/${lost.id}`, ops))).toMatchObject({
      status: 'IN_PROGRESS',
      allocatedBin: { id: bin.R3 },
      usedAlternate: true,
    });
  });

  it('an open bin exception blocks the bin: confirm → 422 and the allocation is dropped', async () => {
    const ex = await call(app, 'POST', `/wms/storage/bins/${bin.R3}/exceptions`, ops, { type: 'CAPACITY', note: 'Shelf beam bent' });
    expect(ex.statusCode, ex.body).toBe(201);
    expect((await call(app, 'POST', `/wms/putaway/tasks/${lost.id}/verify-bin`, ops, { binCode: 'R3', method: 'SCAN' })).statusCode).toBe(200);
    const ver = data<Task>(await call(app, 'GET', `/wms/putaway/tasks/${lost.id}`, ops)).version;
    const c = await call(app, 'POST', `/wms/putaway/tasks/${lost.id}/confirm`, ops, { expectedVersion: ver, confirmedChecks: true }, idem());
    expect(c.statusCode).toBe(422);
    expect(errorOf(c).details).toMatchObject({ reason: 'INCOMPATIBLE_BIN' });
    expect(data<Task>(await call(app, 'GET', `/wms/putaway/tasks/${lost.id}`, ops))).toMatchObject({ status: 'IN_PROGRESS', allocatedBin: null });
    const { zones } = data<{ zones: { racks: { bins: { code: string; state: string }[] }[] }[] }>(
      await call(app, 'GET', `/wms/storage/grid?warehouseId=${W}&fresh=true`, ops),
    );
    const cells = zones.flatMap((z) => z.racks.flatMap((r) => r.bins));
    expect(cells.find((b) => b.code === 'R3')?.state).toBe('BLOCKED');
    expect(cells.find((b) => b.code === 'R1')?.state).toBe('OCCUPIED');
  });

  it('one unit QR on two tasks in parallel → one claim, the other 409 UNIT_CLAIMED; cancel frees it', async () => {
    const u1 = await receive('FL-UNIT', 5);
    const u2 = await receive('FL-UNIT', 5);
    for (const r of [u1, u2]) await grn(r.rcv);
    receiptU = [u1.receiptId, u2.receiptId];
    const [a, b] = await Promise.all(receiptU.map(taskOf));
    const gen = await call(app, 'POST', `/wms/stock/batches/${a!.batch.id}/units/generate`, ops, { warehouseId: W });
    expect(gen.statusCode, gen.body).toBe(201);
    const unit = (await db().wmsStockUnit.findFirstOrThrow({ where: { batchId: a!.batch.id, warehouseId: W }, orderBy: { seq: 'asc' } })).qrCode;
    for (const t of [a!, b!]) expect((await call(app, 'POST', `/wms/putaway/tasks/${t.id}/start`, ops)).statusCode).toBe(200);
    const res = await Promise.all([a!, b!].map((t) => call(app, 'POST', `/wms/putaway/tasks/${t.id}/scan`, ops, { code: unit, method: 'SCAN' })));
    expect(res.map((r) => r.statusCode).sort(), res.map((r) => r.body).join('\n')).toEqual([200, 409]);
    const loser = res.findIndex((r) => r.statusCode === 409);
    expect(errorOf(res[loser]!).details).toMatchObject({ reason: 'UNIT_CLAIMED' });
    const holder = [a!, b!][1 - loser]!;
    const other = [a!, b!][loser]!;
    expect((await call(app, 'POST', `/wms/putaway/tasks/${holder.id}/cancel`, ops, { reason: 'Wrong pallet picked up' })).statusCode).toBe(200);
    const retry = await call(app, 'POST', `/wms/putaway/tasks/${other.id}/scan`, ops, { code: unit, method: 'SCAN' });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(await db().wmsUnitClaim.count({ where: { taskId: holder.id } })).toBe(0);
  });

  it('release-check, quality review, QC hold → quarantined (GRN-posted only) and GRN_PENDING', async () => {
    const chk = data<{ releasableQty: number; qcHold: number; canRelease: boolean; blockers: string[]; inspection: { grnPosted: boolean } | null }>(
      await call(app, 'GET', `/wms/stock/quality/release-check?warehouseId=${W}&batchId=${won.batch.id}&binId=${bin.R1}`, ops),
    );
    expect(chk).toMatchObject({ qcHold: 300, releasableQty: 300, canRelease: true, blockers: [] });
    expect(chk.inspection?.grnPosted).toBe(true);
    // A handheld user with only the local key: batch has no quality record → NEEDS_GLOBAL_RELEASE.
    const hand = staff(['inventory.view', 'quality.release_local']);
    const local = data<{ canRelease: boolean; needsGlobalRelease: boolean; blockers: string[] }>(
      await call(app, 'GET', `/wms/stock/quality/release-check?warehouseId=${W}&batchId=${won.batch.id}`, hand),
    );
    expect(local).toMatchObject({ canRelease: false, needsGlobalRelease: true });
    expect(local.blockers).toContain('NEEDS_GLOBAL_RELEASE');
    const rv = await call(app, 'POST', '/wms/stock/quality/review', ops, {
      warehouseId: W,
      batchId: won.batch.id,
      binId: bin.R1,
      reasonCode: 'AWAITING_COA',
      note: 'COA not uploaded yet',
      raiseException: true,
    });
    expect(rv.statusCode, rv.body).toBe(200);
    expect(data<{ decision: string; exception: { exNo: string } | null }>(rv)).toMatchObject({ decision: 'KEEP_ON_HOLD' });
    expect(data<{ exception: { exNo: string } }>(rv).exception.exNo).toMatch(/^EX-/);
    const q = await call(app, 'POST', '/wms/stock/quality/hold', ops, {
      warehouseId: W,
      batchId: won.batch.id,
      binId: bin.R1,
      qty: 10,
      from: 'QC_HOLD',
      reason: 'Torn bags',
    });
    expect(q.statusCode, q.body).toBe(200);
    expect((await position(won.batch.id, bin.R1))).toMatchObject({ qcHold: 290, quarantined: 10 });
    // CN without a GRN: QC hold cannot be quarantined here (inspection does that).
    const p = await receive('FL-PEND', 20);
    pendingRcv = p.rcv;
    const pb = (await db().wmsBatch.findFirstOrThrow({ where: { batchNo: 'FL-PEND', variantId: A } })).id;
    const pend = await call(app, 'POST', '/wms/stock/quality/hold', ops, { warehouseId: W, batchId: pb, from: 'QC_HOLD', reason: 'Wet cartons' });
    expect(errorOf(pend).details).toMatchObject({ reason: 'GRN_PENDING' });
    const pc = data<{ releasableQty: number; blockers: string[] }>(
      await call(app, 'GET', `/wms/stock/quality/release-check?warehouseId=${W}&batchId=${pb}`, ops),
    );
    expect(pc.releasableQty).toBe(0);
    expect(pc.blockers).toEqual(expect.arrayContaining(['GRN_PENDING', 'NOTHING_TO_RELEASE']));
    expect(pendingRcv).not.toBe('');
  });

  it('bin transfer R1 → R2 and replenishment of a PICK_FACE bin move released stock only', async () => {
    const rel = await call(app, 'POST', '/wms/stock/quality/release', ops, { warehouseId: W, batchId: won.batch.id, binId: bin.R1, qty: 290 });
    expect(rel.statusCode, rel.body).toBe(200);
    const bt = await call(app, 'POST', '/wms/bin-transfers', ops, { warehouseId: W, sourceBinId: bin.R1, destBinId: bin.R2, batchId: won.batch.id, qty: 50 }, idem());
    expect(bt.statusCode, bt.body).toBe(201);
    const btId = data<{ id: string; taskNo: string }>(bt).id;
    expect(data<{ taskNo: string }>(bt).taskNo).toMatch(/^BT-/);
    expect((await call(app, 'POST', `/wms/bin-transfers/${btId}/scan-source`, ops, { binCode: 'R1' })).statusCode).toBe(200);
    expect((await call(app, 'POST', `/wms/bin-transfers/${btId}/scan-destination`, ops, { binCode: 'R2' })).statusCode).toBe(200);
    const done = await call(app, 'POST', `/wms/bin-transfers/${btId}/confirm`, ops, {}, idem());
    expect(done.statusCode, done.body).toBe(200);
    expect((await position(won.batch.id, bin.R2))?.available).toBe(50);
    expect((await position(won.batch.id, bin.R1))?.available).toBe(240);
    // R2 becomes the SKU's pick face (min 100, max 200) → replenish 150 from R1.
    const b2 = await db().wmsBin.findUniqueOrThrow({ where: { id: bin.R2 } });
    const pf = await call(app, 'PATCH', `/admin/warehouses/${W}/bins/${bin.R2}`, ops, {
      binType: 'PICK_FACE',
      fixedVariantId: A,
      minQty: 100,
      maxQty: 200,
      expectedVersion: b2.version,
    });
    expect(pf.statusCode, pf.body).toBe(200);
    const rp = await call(app, 'POST', '/wms/replenishment/tasks', ops, { warehouseId: W, destBinId: bin.R2 }, idem());
    expect(rp.statusCode, rp.body).toBe(201);
    const task = data<{ id: string; qty: number; card: { destCurrent: number; destMax: number; afterQty: number } }>(rp);
    expect(task).toMatchObject({ qty: 150, card: { destCurrent: 50, destMax: 200, afterQty: 200 } });
    const dup = await call(app, 'POST', '/wms/replenishment/tasks', ops, { warehouseId: W, destBinId: bin.R2, qty: 10 }, idem());
    expect(errorOf(dup).details).toMatchObject({ reason: 'REPLENISH_OPEN' });
    expect((await call(app, 'POST', `/wms/replenishment/tasks/${task.id}/scan-source`, ops, { binCode: 'R1' })).statusCode).toBe(200);
    expect((await call(app, 'POST', `/wms/replenishment/tasks/${task.id}/scan-destination`, ops, { binCode: 'R2' })).statusCode).toBe(200);
    const key = idem();
    const c = await call(app, 'POST', `/wms/replenishment/tasks/${task.id}/complete`, ops, {}, key);
    expect(c.statusCode, c.body).toBe(200);
    expect((await call(app, 'POST', `/wms/replenishment/tasks/${task.id}/complete`, ops, {}, key)).statusCode).toBe(200);
    expect((await position(won.batch.id, bin.R2))?.available).toBe(200);
    expect((await position(won.batch.id, bin.R1))?.available).toBe(90);
  });

  it('D-78: bin transfer with lines[] + remarks is all or none and replays; the transfer log pages', async () => {
    const zoneId = (await db().wmsBin.findUniqueOrThrow({ where: { id: bin.R2 } })).zoneId;
    const rackId = data<{ id: string }>(await call(app, 'POST', `/admin/warehouses/${W}/zones/${zoneId}/racks`, ops, { maxWeightKg: 3000, volumeM3: 10 })).id;
    const fresh = await call(app, 'POST', `/admin/warehouses/${W}/racks/${rackId}/bins`, ops, { bins: [{ code: 'R9', maxWeightKg: 3000, volumeM3: 10, maxUnits: 500 }] });
    expect(fresh.statusCode, fresh.body).toBe(201);
    const R9 = data<{ id: string }[]>(fresh)[0]?.id ?? '';
    const body = { warehouseId: W, sourceBinId: bin.R2, destBinId: R9, remarks: 'Re-slot' };
    const before = await db().wmsFloorTask.count({ where: { warehouseId: W, kind: 'BIN_TRANSFER' } });
    const short = await call(app, 'POST', '/wms/bin-transfers', ops, { ...body, lines: [{ batchId: won.batch.id, qty: 5 }, { batchId: randomUUID(), qty: 5 }] }, idem());
    expect(short.statusCode).toBe(404);
    expect(await db().wmsFloorTask.count({ where: { warehouseId: W, kind: 'BIN_TRANSFER' } })).toBe(before);
    expect((await call(app, 'POST', '/wms/bin-transfers', ops, { ...body, batchId: won.batch.id, qty: 5, lines: [] }, idem())).statusCode).toBe(422);
    const key = idem();
    const made = await call(app, 'POST', '/wms/bin-transfers', ops, { ...body, lines: [{ batchId: won.batch.id, qty: 5 }] }, key);
    expect(made.statusCode, made.body).toBe(201);
    const out = data<{ lines: { id: string; note: string | null }[]; remarks: string }>(made);
    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]?.note).toBe('Re-slot');
    const again = data<{ lines: { id: string }[] }>(await call(app, 'POST', '/wms/bin-transfers', ops, { ...body, lines: [{ batchId: won.batch.id, qty: 5 }] }, key));
    expect(again.lines.map((l) => l.id)).toEqual(out.lines.map((l) => l.id));
    const log = await call(app, 'GET', `/wms/bin-transfers?warehouseId=${W}&page=1&limit=10`, ops);
    expect(log.statusCode, log.body).toBe(200);
    expect(data<{ id: string }[]>(log).some((t) => t.id === out.lines[0]?.id)).toBe(true);
    expect((JSON.parse(log.body) as { meta: { total: number } }).meta.total).toBeGreaterThanOrEqual(2);
    await call(app, 'POST', `/wms/bin-transfers/${out.lines[0]?.id ?? ''}/cancel`, ops, { reason: 'Test clean-up' });
  });

  it('put-away strategy: GET defaults, PUT with version, stale PUT → 409, bad set → 422', async () => {
    const g = data<{ version: number; rules: { type: string; priority: number }[] }>(
      await call(app, 'GET', `/admin/warehouses/${W}/putaway-strategy`, ops),
    );
    expect(g.version).toBe(0);
    expect(g.rules).toHaveLength(5);
    const rules = g.rules.map((r) => ({ type: r.type, priority: 6 - r.priority, enabled: true }));
    const put = await call(app, 'PUT', `/admin/warehouses/${W}/putaway-strategy`, ops, { expectedVersion: 0, rules });
    expect(put.statusCode, put.body).toBe(200);
    expect(data<{ version: number; auditNo: string }>(put)).toMatchObject({ version: 1 });
    expect(data<{ auditNo: string }>(put).auditNo).toMatch(/^RULE-/);
    expect((await call(app, 'PUT', `/admin/warehouses/${W}/putaway-strategy`, ops, { expectedVersion: 0, rules })).statusCode).toBe(409);
    const bad = await call(app, 'PUT', `/admin/warehouses/${W}/putaway-strategy`, ops, { expectedVersion: 1, rules: rules.slice(0, 4) });
    expect(bad.statusCode).toBe(422);
    const panel = data<{ rules: { type: string }[] }>(await call(app, 'GET', `/wms/putaway/strategy?warehouseId=${W}`, ops));
    expect(panel.rules[0]?.type).toBe('NEAREST_EMPTY');
  });

  it('my tasks + operators load include floor tasks', async () => {
    const mine = data<{ open: { source: string }[]; doneToday: { source: string }[] }>(await call(app, 'GET', `/wms/floor/my-tasks?warehouseId=${W}`, ops));
    expect(mine.open.some((t) => t.source === 'PUTAWAY')).toBe(true);
    expect(mine.doneToday.some((t) => t.source === 'REPLENISH')).toBe(true);
    const stats = await call(app, 'GET', `/wms/floor/my-stats?warehouseId=${W}`, ops);
    expect(stats.statusCode, stats.body).toBe(200);
  });
});
