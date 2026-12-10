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
});
