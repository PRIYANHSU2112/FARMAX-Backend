import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, errorOf, productFacts, randomCode, staff } from './harness.js';

/** D-74 Phase 1: receiving → CN → inspection → GRN, accounting stock, PO, races. */
let app: FastifyInstance;
let W = '';
let vendorId = '';
let po1 = '';
let po2 = '';
const A = randomUUID();
const B = randomUUID();
const OPS = [
  'warehouse.view',
  'warehouse.create',
  'warehouse.configure',
  'inventory.view',
  'inventory.configure',
  'inventory.receive',
  'inventory.restock_request',
  'receiving.inspect',
  'receiving.grn',
  'vendors.manage',
  'quality.hold_release',
];
const ops = staff(OPS);
const sup = staff([
  'inventory.view',
  'inventory.restock_approve',
  'receiving.variance_approve',
  'inventory.write_off',
]);
let hand = '';
const idem = () => ({ 'idempotency-key': randomUUID() });
const db = () => app.diContainer.resolve('db');

const facts = (variantId: string, sku: string) => ({
  variantId,
  productId: randomUUID(),
  sku,
  barcode: null,
  productName: `Feed ${sku}`,
  variantName: `Feed ${sku}`,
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

const approvedPo = async (variantId: string, unitPrice: number) => {
  const po = data<{ id: string }>(
    await call(app, 'POST', '/wms/stock/restock-requests', ops, {
      type: 'PROCUREMENT',
      destWarehouseId: W,
      vendorId,
      requiredBy: '2026-12-31',
      lines: [{ variantId, requestedQty: 1000, unitPrice }],
    }),
  );
  expect((await call(app, 'POST', `/wms/stock/restock-requests/${po.id}/submit`, ops)).statusCode).toBe(200);
  const ok = await call(app, 'POST', `/admin/wms/stock/restock-requests/${po.id}/approve`, sup, {});
  expect(ok.statusCode, ok.body).toBe(200);
  return data<{ id: string; poNo: string; subtotal: string; taxTotal: string; total: string }>(ok);
};

interface Detail { id: string; status: string; version: number }
const start = async (lines: object[], restockRequestId: string | null) => {
  const s = await call(app, 'POST', '/wms/receiving', ops, {
    warehouseId: W,
    restockRequestId,
    vendorId: restockRequestId === null ? vendorId : null,
  });
  expect(s.statusCode, s.body).toBe(201);
  const id = data<Detail>(s).id;
  const ch = await call(app, 'PUT', `/wms/receiving/${id}/challan`, ops, {
    challanNo: `DC-${randomUUID().slice(0, 6)}`,
    challanDate: '2026-12-08',
  });
  expect(ch.statusCode, ch.body).toBe(200);
  const v = data<Detail>(await call(app, 'GET', `/wms/receiving/${id}`, ops)).version;
  const ln = await call(app, 'PUT', `/wms/receiving/${id}/lines`, ops, { expectedVersion: v, lines });
  expect(ln.statusCode, ln.body).toBe(200);
  return id;
};

interface InspLine { receiptId: string; lineNo: number; qcHoldQty: number }
const inspect = async (id: string) => {
  const lines = data<{ lines: InspLine[] }>(await call(app, 'GET', `/wms/receiving/${id}/inspection`, ops)).lines;
  const res = await call(app, 'POST', `/wms/receiving/${id}/inspection/decide`, ops, {
    lines: lines.map((l) => ({ receiptId: l.receiptId, lineNo: l.lineNo, acceptedQty: l.qcHoldQty, holdQty: 0 })),
  });
  expect(res.statusCode, res.body).toBe(200);
  return lines;
};

const approveVariances = async (id: string) => {
  const vars = data<{ id: string; version: number; status: string }[]>(
    await call(app, 'GET', `/wms/receiving/variances?receivingId=${id}&warehouseId=${W}`, ops),
  );
  for (const v of vars.filter((x) => x.status === 'OPEN')) {
    const p = await call(app, 'PATCH', `/wms/receiving/variances/${v.id}`, ops, {
      expectedVersion: v.version,
      reasonCode: 'TRANSIT_DAMAGE',
    });
    expect(p.statusCode, p.body).toBe(200);
    expect((await call(app, 'POST', `/wms/receiving/variances/${v.id}/submit`, ops)).statusCode).toBe(200);
    const ok = await call(app, 'POST', `/admin/wms/receiving/variances/${v.id}/approve`, sup, {});
    expect(ok.statusCode, ok.body).toBe(200);
  }
};

const batchOf = (variantId: string, batchNo: string) =>
  db().wmsBatch.findFirstOrThrow({ where: { variantId, batchNo } });
const COL = { QC_HOLD: 'qcHold', AVAILABLE: 'available', QUARANTINED: 'quarantined' } as const;
const qty = async (batchId: string, status: keyof typeof COL) =>
  (await db().wmsStockPosition.findMany({ where: { warehouseId: W, batchId } })).reduce(
    (s, p) => s + p[COL[status]],
    0,
  );
const release = (who: string, batchId: string, n: number) =>
  call(app, 'POST', '/wms/stock/quality/release', who, { warehouseId: W, batchId, qty: n, reason: 'IT release' });

describe.skipIf(DB_URL === undefined)('D-74 receiving & accounting stock against Postgres', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await db().wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    await db().wmsApprovalRule.deleteMany({});
    productFacts.set(A, facts(A, `RA-${A.slice(0, 4)}`));
    productFacts.set(B, facts(B, `RB-${B.slice(0, 4)}`));
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', ops, {
        code: randomCode('rcv'),
        name: 'IT Receiving Hub',
        type: 'DEPOT',
        addressLine: 'Plot 6, Auto Nagar',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: '534007',
        temperatureClasses: ['AMB'],
      }),
    ).id;
    // A SETUP warehouse is invisible to warehouse-scoped staff; the handheld test needs it live.
    await db().wmsWarehouse.update({ where: { id: W }, data: { status: 'ACTIVE' } });
    hand = staff([], { [W]: ['warehouse.view', 'inventory.view', 'quality.release_local'] });
    vendorId = data<{ id: string }>(
      await call(app, 'POST', '/admin/wms/vendors', ops, {
        code: randomCode('V').slice(0, 20),
        name: 'Godavari Feeds',
        defaultOwnership: 'FARMX',
      }),
    ).id;
    po1 = (await approvedPo(A, 125.5)).id;
    po2 = (await approvedPo(B, 80)).id;
  });

  afterAll(async () => {
    await db().wmsWarehouse.update({ where: { id: W }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('approval turns the request into a priced PO (PO number, GST from the SKU, totals, PDF)', async () => {
    const v = data<{ poNo: string; subtotal: string; taxTotal: string; total: string; po: { pdfPath: string } }>(
      await call(app, 'GET', `/wms/stock/restock-requests/${po1}`, ops),
    );
    expect(v.poNo).toMatch(/^PO-\d{4}-\d{4}$/);
    expect([v.subtotal, v.taxTotal, v.total]).toEqual(['125500.00', '6275.00', '131775.00']);
    const pdf = await call(app, 'GET', `/wms/${v.po.pdfPath}`, ops);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    const pre = data<{ lastPrice: { unitPrice: string } | null }[]>(
      await call(app, 'GET', `/wms/stock/restock-requests/prefill?warehouseId=${W}&variantIds=${A}&vendorId=${vendorId}`, ops),
    );
    expect(pre[0]?.lastPrice?.unitPrice).toBe('125.50');
  });

  it('vendor stock through POST /stock/receipts is refused on the panel (use /receiving)', async () => {
    const r = await call(app, 'POST', '/wms/stock/receipts', ops, {
      warehouseId: W,
      lines: [{ variantId: A, batchNo: 'X-1', expiryDate: '2027-06-30', qty: 1 }],
    }, idem());
    expect(r.statusCode).toBe(422);
  });

  let rcv = '';
  let batchA = '';
  it('confirm ×5 in parallel → one CN; book stock trails physical until the GRN', async () => {
    rcv = await start(
      [{ restockRequestId: po1, variantId: A, batchNo: 'RCV-A1', expiryDate: '2027-11-30', countedQty: 100, damagedQty: 10 }],
      po1,
    );
    const res = await Promise.all([1, 2, 3, 4, 5].map(() => call(app, 'POST', `/wms/receiving/${rcv}/confirm`, ops, undefined, idem())));
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(res.filter((r) => r.statusCode === 409)).toHaveLength(4);
    expect(await db().wmsReceipt.count({ where: { receivingId: rcv } })).toBe(1);
    batchA = (await batchOf(A, 'RCV-A1')).id;
    expect(await qty(batchA, 'QC_HOLD')).toBe(90);
    expect(await qty(batchA, 'QUARANTINED')).toBe(10);
    const k = data<{ physical: number; accounting: number; unposted: { pendingGrn: number; rejected: number } }>(
      await call(app, 'GET', `/wms/stock/accounting/kpis?warehouseId=${W}&fresh=1`, ops),
    );
    expect(k).toMatchObject({ physical: 100, accounting: 0, unposted: { pendingGrn: 90, rejected: 10 } });
    const un = data<{ cnNo: string; pendingGrnQty: number }[]>(
      await call(app, 'GET', `/wms/stock/accounting/unposted?warehouseId=${W}`, ops),
    );
    expect(un[0]).toMatchObject({ pendingGrnQty: 90, rejectedUnpostedQty: 10 });
  });

  it('release before the GRN → 409 GRN_PENDING; inspection that does not add up → 422', async () => {
    const r = await release(ops, batchA, 1);
    expect(r.statusCode, r.body).toBe(409);
    expect(errorOf(r).details).toMatchObject({ reason: 'GRN_PENDING' });
    const lines = data<{ lines: InspLine[] }>(await call(app, 'GET', `/wms/receiving/${rcv}/inspection`, ops)).lines;
    const bad = await call(app, 'POST', `/wms/receiving/${rcv}/inspection/decide`, ops, {
      lines: lines.map((l) => ({ receiptId: l.receiptId, lineNo: l.lineNo, acceptedQty: 80, holdQty: 5, reasonCode: 'SEAL' })),
    });
    expect(bad.statusCode).toBe(422);
  });

  it('GRN ×3 in parallel → one GRN; PO accepted; no quality decision → stock stays on QC hold', async () => {
    await inspect(rcv);
    await approveVariances(rcv);
    const res = await Promise.all([1, 2, 3].map(() => call(app, 'POST', `/wms/receiving/${rcv}/grn`, ops, undefined, idem())));
    expect(res.filter((r) => r.statusCode === 200), res.map((r) => r.body).join('\n')).toHaveLength(1);
    const heads = await db().wmsReceipt.findMany({ where: { receivingId: rcv } });
    expect(heads.map((h) => h.grnNo).filter(Boolean)).toHaveLength(1);
    expect(await qty(batchA, 'QC_HOLD')).toBe(90);
    const po = data<{ lines: { acceptedQty: number; receivedQty: number }[] }>(
      await call(app, 'GET', `/wms/stock/restock-requests/${po1}`, ops),
    );
    expect(po.lines[0]).toMatchObject({ receivedQty: 100, acceptedQty: 90 });
  });

  it('release 91 → 409, 90 → AVAILABLE; disposal of the rejected 10 → reconciliation MATCHED', async () => {
    expect((await release(ops, batchA, 91)).statusCode).toBe(409);
    const ok = await release(ops, batchA, 90);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await qty(batchA, 'AVAILABLE')).toBe(90);
    const cn = await db().wmsReceipt.findFirstOrThrow({ where: { receivingId: rcv } });
    const d = await call(app, 'POST', `/wms/receiving/${rcv}/rejected/dispose`, ops, {
      lines: [{ receiptId: cn.id, lineNo: 1, qty: 10 }],
      reasonCode: 'DAMAGED',
    });
    expect(d.statusCode, d.body).toBe(201);
    const dspId = data<{ id: string }>(d).id;
    const parallel = await Promise.all([1, 2].map(() => call(app, 'POST', `/admin/wms/receiving/disposals/${dspId}/approve`, sup, {})));
    expect(parallel.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(await qty(batchA, 'QUARANTINED')).toBe(0);
    const rec = data<{ status: string; variance: number; physical: number; accounting: number }>(
      await call(app, 'GET', `/wms/stock/accounting/reconciliation?warehouseId=${W}&fresh=1`, ops),
    );
    expect(rec).toMatchObject({ status: 'MATCHED', variance: 0, physical: 90, accounting: 90 });
  });

  it('one truck, two POs → two CNs (last finalForGate) and two GRNs; local release needs a quality decision', async () => {
    const id = await start(
      [
        { restockRequestId: po1, variantId: A, batchNo: 'RCV-A2', expiryDate: '2027-10-31', countedQty: 20 },
        { restockRequestId: po2, variantId: B, batchNo: 'RCV-B2', expiryDate: '2027-10-31', countedQty: 30 },
      ],
      null,
    );
    const c = await call(app, 'POST', `/wms/receiving/${id}/confirm`, ops, undefined, idem());
    expect(c.statusCode, c.body).toBe(200);
    const cns = data<{ cns: { cnNo: string; poNo: string | null }[] }>(c).cns;
    expect(cns).toHaveLength(2);
    await inspect(id);
    await approveVariances(id);
    const g = await call(app, 'POST', `/wms/receiving/${id}/grn`, ops, undefined, idem());
    expect(g.statusCode, g.body).toBe(200);
    expect(data<{ grns: unknown[] }>(g).grns).toHaveLength(2);
    const b2 = (await batchOf(B, 'RCV-B2')).id;
    const denied = await release(hand, b2, 5);
    expect(denied.statusCode, denied.body).toBe(403);
    expect(errorOf(denied).details).toMatchObject({ reason: 'NEEDS_GLOBAL_RELEASE' });
    await db().wmsBatch.update({ where: { id: b2 }, data: { qualityState: 'RELEASED', qualityStateVersion: 1 } });
    const ok = await release(hand, b2, 5);
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it('void after stock moved → 409 STOCK_ALREADY_MOVED', async () => {
    const r = await call(app, 'POST', `/wms/receiving/${rcv}/void`, ops, { reason: 'Wrong truck' });
    expect(r.statusCode).toBe(409);
  });

  it('D-78: queue stages, temperature, GRN submit → reject → approve (SoD, race), comments, timeline', async () => {
    const both = staff(['inventory.view', 'receiving.grn', 'receiving.grn_approve']);
    const chk = staff(['inventory.view', 'receiving.grn_approve']);
    const local = staff([], { [W]: ['inventory.view', 'receiving.grn_approve'] });
    interface Row { id: string; queueStage: string | null; qcStatus: string | null; grnStatus: string | null; receivedQty: number }
    interface Det {
      queueStage: string | null;
      lines: { batchNo: string | null; tempC: number | null; scanStatus: string }[];
      grn: { status: string | null; no: string | null; approval: { rejectionNote: string | null; tier: number | null } | null };
    }
    const listed = async (qs: string) => {
      const r = await call(app, 'GET', `/wms/receiving?warehouseId=${W}&${qs}`, ops);
      expect(r.statusCode, r.body).toBe(200);
      const b = JSON.parse(r.body) as { data: Row[]; meta: { total?: number; page?: number } };
      return { row: b.data.find((x) => x.id === id), meta: b.meta };
    };
    const det = async () => data<Det>(await call(app, 'GET', `/wms/receiving/${id}`, ops));
    const grnOf = (who: string) => call(app, 'POST', `/wms/receiving/${id}/grn`, who, undefined, idem());
    const submit = (who: string) => call(app, 'POST', `/wms/receiving/${id}/grn/submit`, who, { note: 'Checked' });
    const approve = (who: string) => call(app, 'POST', `/admin/wms/receiving/${id}/grn/approve`, who, {}, idem());

    const id = await start(
      [{ restockRequestId: po1, variantId: A, batchNo: 'RCV-D78', expiryDate: '2027-11-30', countedQty: 20, tempC: 4.5 }],
      po1,
    );
    expect((await det()).lines.find((l) => l.batchNo === 'RCV-D78')).toMatchObject({ tempC: 4.5, scanStatus: 'SCANNED' });
    const inProgress = await listed('stage=IN_PROGRESS&page=1&limit=20');
    expect(inProgress.row).toMatchObject({ queueStage: 'IN_PROGRESS', qcStatus: null, grnStatus: null, receivedQty: 20 });
    expect(inProgress.meta.total).toBeGreaterThanOrEqual(1);
    expect((await call(app, 'GET', `/wms/receiving?warehouseId=${W}&page=1&cursor=x`, ops)).statusCode).toBe(422);

    expect((await call(app, 'POST', `/wms/receiving/${id}/confirm`, ops, undefined, idem())).statusCode).toBe(200);
    expect((await listed('stage=PENDING_QC')).row).toMatchObject({ qcStatus: 'PENDING' });
    await inspect(id);
    expect((await det()).queueStage).toBe('QC_PASSED');

    // open variances (counted 20 of the PO) block the GRN until approved
    const openVars = await db().wmsReceivingVariance.count({ where: { receivingId: id, status: 'OPEN' } });
    if (openVars > 0) {
      expect((await listed('grnStatus=BLOCKED&page=1')).row).toMatchObject({ grnStatus: 'BLOCKED' });
      const blocked = await submit(ops);
      expect(errorOf(blocked).details?.reason ?? errorOf(blocked).code, blocked.body).toMatch(/GRN_BLOCKED|CONFLICT/);
      expect(blocked.statusCode).toBe(409);
      await approveVariances(id);
    }
    expect((await listed('grnStatus=READY&page=1')).row).toMatchObject({ grnStatus: 'READY' });
    const counts = data<{ stages: Record<string, number>; grn: { ready: number } }>(
      await call(app, 'GET', `/wms/receiving/counts?warehouseId=${W}`, ops),
    );
    expect(counts.grn.ready).toBeGreaterThanOrEqual(1);
    expect(counts.stages.QC_PASSED).toBeGreaterThanOrEqual(1);

    // setting on → the direct GRN is refused
    const key = { key_scope: { key: 'receiving.grnApprovalRequired', scope: 'GLOBAL' } };
    await db().wmsSetting.upsert({ where: key, create: { key: 'receiving.grnApprovalRequired', scope: 'GLOBAL', value: true }, update: { value: true } });
    const needs = await grnOf(ops);
    await db().wmsSetting.delete({ where: key });
    expect(needs.statusCode, needs.body).toBe(409);
    expect(needs.body).toContain('GRN_APPROVAL_REQUIRED');

    // submit → pending; direct GRN and a second submit are refused
    expect((await approve(chk)).body).toContain('GRN_NOT_SUBMITTED');
    const sub = await submit(both);
    expect(sub.statusCode, sub.body).toBe(200);
    expect(data<Det>(sub).grn).toMatchObject({ status: 'PENDING_APPROVAL', approval: { tier: 1 } });
    expect((await submit(both)).body).toContain('GRN_PENDING_APPROVAL');
    expect((await grnOf(ops)).body).toContain('GRN_PENDING_APPROVAL');
    expect((await listed('grnStatus=PENDING_APPROVAL&page=1')).row).toMatchObject({ grnStatus: 'PENDING_APPROVAL' });

    // segregation of duties: the maker, a warehouse-scoped approver and a non-approver are refused
    const same = await approve(both);
    expect(same.statusCode, same.body).toBe(403);
    expect(same.body).toContain('SAME_PERSON');
    expect((await approve(local)).statusCode).toBe(403);
    expect((await approve(ops)).statusCode).toBe(403);

    // reject → note on the thread, back to READY
    expect((await call(app, 'POST', `/admin/wms/receiving/${id}/grn/reject`, chk, {})).statusCode).toBe(422);
    const rej = await call(app, 'POST', `/admin/wms/receiving/${id}/grn/reject`, chk, { note: 'Invoice qty mismatch' });
    expect(rej.statusCode, rej.body).toBe(200);
    expect(data<Det>(rej).grn).toMatchObject({ status: 'READY', approval: { rejectionNote: 'Invoice qty mismatch' } });
    const add = await call(app, 'POST', `/wms/receiving/${id}/comments`, ops, { body: 'Fixed, please re-check' });
    expect(add.statusCode, add.body).toBe(201);
    expect((await call(app, 'POST', `/wms/receiving/${id}/comments`, hand, { body: 'x' })).statusCode).toBe(403);
    const thread = data<{ items: { body: string; mine: boolean }[] }>(
      await call(app, 'GET', `/wms/receiving/${id}/comments`, ops),
    ).items;
    expect(thread.map((c) => c.body)).toEqual(['Checked', 'Invoice qty mismatch', 'Fixed, please re-check']);
    expect(thread.map((c) => c.mine)).toEqual([false, false, true]);

    // resubmit; approve ×3 in parallel → one GRN
    expect((await submit(both)).statusCode).toBe(200);
    const res = await Promise.all([1, 2, 3].map(() => approve(chk)));
    expect(res.filter((r) => r.statusCode === 200), res.map((r) => r.body).join('\n')).toHaveLength(1);
    const heads = await db().wmsReceipt.findMany({ where: { receivingId: id } });
    expect(heads.map((h) => h.grnNo).filter(Boolean)).toHaveLength(1);
    const after = await det();
    expect(after.grn.status).toBe('GENERATED');
    expect(after.grn.no).toBe(heads[0]?.grnNo);

    const tl = data<{ items: { label: string; at: string }[]; next: { label: string } | null }>(
      await call(app, 'GET', `/wms/receiving/${id}/timeline`, ops),
    );
    const labels = tl.items.map((x) => x.label);
    for (const l of ['Receiving started', 'GRN submitted for approval', 'GRN sent back', 'GRN approved', 'GRN generated'])
      expect(labels).toContain(l);
    expect([...tl.items].sort((a, z) => a.at.localeCompare(z.at))).toEqual(tl.items);
    expect(tl.next?.label).toBe('Print labels and put away');
  });

  it('D-78: overview period trend + delta; vendor scorecards list (page + total)', async () => {
    const ist = (offsetDays: number) =>
      new Date(Date.now() + 330 * 60_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
    const o = await call(app, 'GET', `/wms/receiving/overview?warehouseId=${W}`, ops);
    expect(o.statusCode, o.body).toBe(200);
    const ov = data<{
      qrPending: number;
      qcHolds: number;
      discrepancies: number;
      trend: { day: string; receivedQty: number; consignments: number }[];
      received: { consignments: number; qty: number; delta: { previous: number; changePct: number | null; basis: string } };
    }>(o);
    expect(ov.trend).toHaveLength(7);
    expect(ov.trend.at(-1)?.day).toBe(ist(0));
    const posted = await db().wmsReceiving.count({ where: { warehouseId: W, status: 'GRN_POSTED' } });
    expect(posted).toBeGreaterThanOrEqual(2);
    expect(ov.received.consignments).toBe(posted);
    expect(ov.trend.at(-1)?.consignments).toBe(posted);
    expect(ov.received.qty).toBeGreaterThan(0);
    expect(ov.received.delta).toEqual({ previous: 0, changePct: null, basis: 'PREVIOUS_PERIOD' });
    expect(ov.qrPending).toBeGreaterThanOrEqual(0);
    expect(ov.qcHolds).toBe(0);
    expect(ov.discrepancies).toBeGreaterThanOrEqual(0);

    // a period that ends yesterday: nothing received in it, today is not compared
    const past = data<typeof ov>(
      await call(app, 'GET', `/wms/receiving/overview?warehouseId=${W}&from=${ist(-3)}&to=${ist(-1)}`, ops),
    );
    expect(past.trend.map((t) => t.day)).toEqual([ist(-3), ist(-2), ist(-1)]);
    expect(past.received.consignments).toBe(0);
    expect((await call(app, 'GET', `/wms/receiving/overview?warehouseId=${W}&from=${ist(0)}`, ops)).statusCode).toBe(422);

    const sc = await call(app, 'GET', `/wms/receiving/vendor-scorecards?warehouseId=${W}&from=${ist(-1)}&to=${ist(0)}&limit=10`, ops);
    expect(sc.statusCode, sc.body).toBe(200);
    const body = JSON.parse(sc.body) as {
      data: { vendor: { id: string; code: string | null; name: string | null }; receivings: number; otifPct: number | null; openClaims: number; rating: { band: string | null } }[];
      meta: { total: number; page: number };
    };
    expect(body.meta).toMatchObject({ total: 1, page: 1 });
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ vendor: { id: vendorId, name: 'Godavari Feeds' }, receivings: posted });
    expect(body.data[0]?.vendor.code).not.toBeNull();
    expect(typeof body.data[0]?.openClaims).toBe('number');
    const one = data<{ otifPct: number | null; rating: { band: string | null } }>(
      await call(app, 'GET', `/wms/receiving/vendor-scorecard?warehouseId=${W}&vendorId=${vendorId}&from=${ist(-1)}&to=${ist(0)}`, ops),
    );
    expect(body.data[0]?.otifPct).toBe(one.otifPct);
    expect(body.data[0]?.rating.band).toBe(one.rating.band);
    const page2 = JSON.parse(
      (await call(app, 'GET', `/wms/receiving/vendor-scorecards?warehouseId=${W}&from=${ist(-1)}&to=${ist(0)}&page=2&limit=10`, ops)).body,
    ) as { data: unknown[] };
    expect(page2.data).toHaveLength(0);
  });

  it('D-78 (D13): batch by hand (same again → existing, other expiry → 409); one-form Create GRN', async () => {
    const mk = (expiryDate: string) =>
      call(app, 'POST', '/wms/stock/batches', ops, { variantId: B, batchNo: 'hand-01', mfgDate: '2026-12-01', expiryDate });
    const first = await mk('2027-12-01');
    expect(first.statusCode, first.body).toBe(201);
    const made = data<{ id: string; batchNo: string; created: boolean }>(first);
    expect(made).toMatchObject({ batchNo: 'HAND-01', created: true });
    const again = await mk('2027-12-01');
    expect(again.statusCode).toBe(200);
    expect(data<{ id: string; created: boolean }>(again)).toMatchObject({ id: made.id, created: false });
    expect((await mk('2028-01-01')).body).toContain('BATCH_MISMATCH');
    expect((await mk('2026-11-01')).statusCode).toBe(422);
    expect(
      (await call(app, 'POST', '/wms/stock/batches', ops, { variantId: randomUUID(), batchNo: 'X1' })).statusCode,
    ).toBe(422);
    expect((await call(app, 'POST', '/wms/stock/batches', hand, { variantId: B, batchNo: 'X2' })).statusCode).toBe(403);

    const body = {
      warehouseId: W,
      restockRequestId: po2,
      challanNo: 'dc-quick-1',
      challanDate: '2026-12-10',
      dockCode: 'D-02',
      lines: [{ variantId: B, batchNo: 'HAND-01', expiryDate: '2027-12-01', countedQty: 40 }],
    };
    const key = idem();
    const before = await db().wmsReceiving.count({ where: { warehouseId: W } });
    const q1 = await call(app, 'POST', '/wms/receiving/quick', ops, body, key);
    expect(q1.statusCode, q1.body).toBe(201);
    const d1 = data<{ id: string; status: string; challan: { no: string | null }; lines: { lineNo: number; countedQty: number; batchNo: string | null }[] }>(q1);
    expect(d1.status).toBe('REVIEW');
    // the form line filled the open PO line instead of adding an unplanned one
    expect(d1.lines).toHaveLength(1);
    expect(d1.lines[0]).toMatchObject({ countedQty: 40, batchNo: 'HAND-01' });
    const replay = await call(app, 'POST', '/wms/receiving/quick', ops, body, key);
    expect(data<{ id: string }>(replay).id).toBe(d1.id);
    expect(await db().wmsReceiving.count({ where: { warehouseId: W } })).toBe(before + 1);

    // a failing step cancels the half-made receiving
    const bad = await call(app, 'POST', '/wms/receiving/quick', ops, {
      ...body,
      challanNo: 'dc-quick-2',
      lines: [{ variantId: B, batchNo: 'HAND-01', countedQty: 5, damagedQty: 9 }],
    }, idem());
    expect(bad.statusCode, bad.body).toBe(422);
    expect(await db().wmsReceiving.count({ where: { warehouseId: W, status: { notIn: ['CANCELLED'] } } })).toBe(
      (await db().wmsReceiving.count({ where: { warehouseId: W } })) - 1,
    );
    expect((await call(app, 'POST', '/wms/receiving/quick', ops, { ...body, restockRequestId: undefined }, idem())).statusCode).toBe(422);
  });
});
