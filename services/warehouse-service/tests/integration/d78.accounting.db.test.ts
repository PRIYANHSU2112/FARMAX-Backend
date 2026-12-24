import { createHmac, randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, INTERNAL_TOKEN, buildTestApp, call, data, errorOf, feedRows, grantAt, randomCode, staff } from './harness.js';

/** D-78 D5 supplier invoices (N44–N49): capture, GRN / PO match, finance verify / post / reject, SoD, races. */
let app: FastifyInstance;
const admin = staff(['warehouse.view', 'warehouse.create', 'warehouse.configure']);
const finance = staff(['warehouse.view', 'inventory.view', 'accounting.verify', 'accounting.post']);
const clerk = staff([]);
const V1 = randomUUID();
const V2 = randomUUID();
const VENDOR = randomUUID();
const idem = (k = randomUUID()) => ({ 'idempotency-key': k });
const db = () => app.diContainer.resolve('db');
const reason = (r: Parameters<typeof errorOf>[0]) => errorOf(r).details?.reason;

const receipt = (uploaderId: string) => {
  const body = Buffer.from(
    JSON.stringify({
      purpose: 'wms_document',
      key: `test/wms/${randomCode('si')}.pdf`,
      uploaderId,
      kind: 'document',
      mime: 'application/pdf',
      size: 4096,
      fileName: 'invoice.pdf',
      scanStatus: 'CLEAN',
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
  ).toString('base64url');
  return `${body}.${createHmac('sha256', INTERNAL_TOKEN).update(body).digest('base64url')}`;
};

interface Inv {
  id: string;
  docNo: string;
  status: string;
  version: number;
  hasDiscrepancy: boolean;
  taxablePaise: number;
  totalPaise: number;
  grnValuePaise: number | null;
  valueDiffPaise: number | null;
  lines: { variantId: string; grnQty: number; invoiceQty: number; qtyDiff: number; rateDiffPaise: number | null }[];
  history: { action: string }[];
}

describe.skipIf(DB_URL === undefined)('D-78 supplier invoices against Postgres', () => {
  let W = '';
  let RCV = '';
  let OPEN = '';
  let INV = '';
  const lines = (v2Qty: number) => [
    { variantId: V1, qty: 10, ratePaise: 10_000 },
    { variantId: V2, qty: v2Qty, ratePaise: 5_000 },
  ];

  beforeAll(async () => {
    app = await buildTestApp();
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', admin, {
        code: randomCode('si'),
        name: 'IT D-78 Accounts',
        type: 'DEPOT',
        addressLine: 'Plot 5, Industrial Estate',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: '534001',
        temperatureClasses: ['AMB'],
      }),
    ).id;
    grantAt(clerk, W, ['warehouse.view', 'inventory.view', 'inventory.receive']);
    const po = await db().wmsRestockRequest.create({
      data: {
        requestNo: randomCode('RST').slice(0, 20),
        type: 'PROCUREMENT',
        destWarehouseId: W,
        requiredBy: new Date('2026-12-31'),
        periodMonth: new Date('2026-12-01'),
        createdBy: admin,
        lines: {
          create: [
            { variantId: V1, requestedQty: 10, unitPrice: '100.00' },
            { variantId: V2, requestedQty: 5, unitPrice: '50.00' },
          ],
        },
      },
    });
    const cn = await db().wmsReceipt.create({
      data: {
        cnNo: randomCode('CN').slice(0, 20),
        grnNo: randomCode('GRN').slice(0, 20),
        warehouseId: W,
        sourceType: 'VENDOR',
        idempotencyKey: randomUUID(),
        lines: {
          create: [
            { lineNo: 1, variantId: V1, batchId: randomUUID(), qty: 10, ownerType: 'FARMX', initialStatus: 'AVAILABLE', grnAcceptedQty: 10 },
            { lineNo: 2, variantId: V2, batchId: randomUUID(), qty: 5, ownerType: 'FARMX', initialStatus: 'AVAILABLE', grnAcceptedQty: 5 },
          ],
        },
      },
    });
    const rcv = (status: 'GRN_POSTED' | 'INSPECTED') =>
      db().wmsReceiving.create({
        data: {
          rcvNo: randomCode('RCV').slice(0, 20),
          warehouseId: W,
          vendorId: VENDOR,
          vendorName: 'IT Vendor',
          restockRequestId: po.id,
          status,
          createdBy: clerk,
          ...(status === 'GRN_POSTED' ? { grnPostedAt: new Date(), grnPostedBy: admin } : {}),
          lines: {
            create: [
              { lineNo: 1, variantId: V1, countedQty: 10, receiptId: cn.id, receiptLineNo: 1 },
              { lineNo: 2, variantId: V2, countedQty: 5, receiptId: cn.id, receiptLineNo: 2 },
            ],
          },
        },
      });
    RCV = (await rcv('GRN_POSTED')).id;
    OPEN = (await rcv('INSPECTED')).id;
  });
  afterAll(async () => {
    await app.close();
  });

  const capture = (rcvId: string, v2Qty: number, key = randomUUID(), invoiceNo = 'INV-778') =>
    call(
      app,
      'POST',
      `/wms/receiving/${rcvId}/supplier-invoice`,
      clerk,
      { invoiceNo, invoiceDate: '2026-12-10', taxPaise: 1_800, lines: lines(v2Qty), documents: [receipt(clerk)] },
      idem(key),
    );

  it('N46 capture matches GRN units + PO rates; replays are idempotent; one live invoice per GRN', async () => {
    expect(reason(await capture(OPEN, 5))).toBe('GRN_NOT_POSTED');
    expect((await app.inject({ method: 'GET', url: '/internal/wms/accounting/supplier-invoices' })).statusCode).toBe(401);
    const key = randomUUID();
    const res = await capture(RCV, 6, key);
    expect(res.statusCode).toBe(201);
    const inv = data<Inv>(res);
    INV = inv.id;
    expect(inv.docNo).toMatch(/^SI-\d{4}-\d{4}$/);
    expect(inv).toMatchObject({ status: 'PENDING', hasDiscrepancy: true, taxablePaise: 130_000, totalPaise: 131_800, grnValuePaise: 125_000, valueDiffPaise: 5_000 });
    expect(inv.lines.find((l) => l.variantId === V2)).toMatchObject({ grnQty: 5, invoiceQty: 6, qtyDiff: 1, rateDiffPaise: 0 });
    expect(data<Inv>(await capture(RCV, 6, key)).id).toBe(INV);
    expect(reason(await capture(RCV, 5))).toBe('INVOICE_EXISTS');
    const stranger = await call(app, 'POST', `/wms/receiving/${RCV}/supplier-invoice`, clerk, {
      invoiceNo: 'X1', invoiceDate: '2026-12-10', taxPaise: 0, lines: [{ variantId: randomUUID(), qty: 1, ratePaise: 1 }], documents: [receipt(clerk)],
    }, idem());
    expect(stranger.statusCode).toBe(422);
  });

  it('N47 / N49 verify needs finance + a note on mismatch; reject → re-capture on the same record', async () => {
    expect((await call(app, 'POST', `/wms/stock/accounting/documents/${INV}/verify`, clerk, { expectedVersion: 0 })).statusCode).toBe(403);
    expect((await call(app, 'POST', `/admin/wms/stock/accounting/documents/${INV}/verify`, finance, { expectedVersion: 0 })).statusCode).toBe(422);
    expect(reason(await call(app, 'POST', `/admin/wms/stock/accounting/documents/${INV}/verify`, finance, { expectedVersion: 9, note: 'checked' }))).toBe('VERSION_CONFLICT');
    const v = await call(app, 'POST', `/admin/wms/stock/accounting/documents/${INV}/verify`, finance, { expectedVersion: 0, note: 'Extra unit accepted by phone' });
    expect(data<Inv>(v)).toMatchObject({ status: 'VERIFIED', version: 1 });
    const rj = await call(app, 'POST', `/admin/wms/stock/accounting/documents/${INV}/reject`, finance, { expectedVersion: 1, reason: 'Quantity must match GRN' });
    expect(data<Inv>(rj).status).toBe('REJECTED');
    const again = data<Inv>(await capture(RCV, 5));
    expect(again).toMatchObject({ id: INV, status: 'PENDING', hasDiscrepancy: false });
    expect(again.history.map((h) => h.action)).toEqual(['CAPTURED', 'VERIFIED', 'REJECTED', 'RESUBMITTED']);
  });

  it('N48 the capturer never decides; approve is race-free', async () => {
    grantAt(clerk, W, ['warehouse.view', 'inventory.view', 'inventory.receive', 'accounting.verify']);
    const cur = data<Inv>(await call(app, 'GET', `/wms/stock/accounting/documents/${INV}`, clerk));
    expect(reason(await call(app, 'POST', `/wms/stock/accounting/documents/${INV}/verify`, clerk, { expectedVersion: cur.version }))).toBe('SAME_USER');
    const v = data<Inv>(await call(app, 'POST', `/admin/wms/stock/accounting/documents/${INV}/verify`, finance, { expectedVersion: cur.version }));
    expect(v.status).toBe('VERIFIED');
    const [a, b] = await Promise.all([
      call(app, 'POST', `/admin/wms/stock/accounting/documents/${INV}/approve`, finance, { expectedVersion: v.version }),
      call(app, 'POST', `/admin/wms/stock/accounting/documents/${INV}/approve`, finance, { expectedVersion: v.version }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect(data<Inv>(a.statusCode === 200 ? a : b).status).toBe('POSTED');
    expect(await db().wmsAuditLog.count({ where: { targetId: INV, action: 'supplier_invoice.posted' } })).toBe(1);
    // D-84: only now accounting-service reads it, with what FarmX really bought.
    expect((await feedRows<{ id: string }>(app, 'supplier-invoices')).filter((r) => r.id === INV)).toMatchObject([
      {
        docNo: v.docNo,
        invoiceNo: 'INV-778',
        invoiceDate: '2026-12-10',
        taxablePaise: 125_000,
        taxPaise: 1_800,
        totalPaise: 126_800,
        vendorId: VENDOR,
        lines: [
          { variantId: V1, qty: 10, amountPaise: 100_000, owned: true },
          { variantId: V2, qty: 5, amountPaise: 25_000, owned: true },
        ],
      },
    ]);
  });

  it('N44 ledger: scoped list, exact total, donut + pending-invoice KPI', async () => {
    const res = await call(app, 'GET', `/wms/stock/accounting/documents?warehouseId=${W}`, clerk);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { data: Inv[]; meta: { total: number; page: number; summary: { byStatus: Record<string, number>; pendingInvoice: number } } };
    expect(body.data.map((r) => r.id)).toEqual([INV]);
    expect(body.meta).toMatchObject({ total: 1, page: 1, summary: { byStatus: { POSTED: 1, PENDING: 0 }, pendingInvoice: 0 } });
    const q = JSON.parse((await call(app, 'GET', `/admin/wms/stock/accounting/documents?warehouseId=${W}&q=inv-778`, finance)).body) as { meta: { total: number } };
    expect(q.meta.total).toBe(1);
    expect((await call(app, 'GET', `/wms/stock/accounting/documents/${INV}`, staff([]))).statusCode).toBe(403);
  });
});
