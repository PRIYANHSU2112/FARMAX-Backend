import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DB_URL,
  buildTestApp,
  call,
  data,
  errorOf,
  feedRows,
  inventoryCutover,
  productFacts,
  randomCode,
  staff,
} from './harness.js';

/** D-77 W12 / W21.08: scan-out, documents, receipt with damage, claim, completion, cancel, lanes, engine. */
let app: FastifyInstance;
const ALL = [
  'warehouse.view',
  'warehouse.configure',
  'warehouse.create',
  'inventory.view',
  'inventory.receive',
  'inventory.transfer',
  'inventory.restock_request',
  'inventory.restock_approve',
  'quality.hold_create',
  'quality.hold_release',
];
const admin = staff(ALL);
const admin2 = staff(ALL);
const A = randomUUID();
const TAG = randomUUID().slice(0, 4).toUpperCase();
const EAN = `890${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
const ean13 = (twelve: string) => {
  const sum = Array.from(twelve, Number).reduce((s, d, i) => s + d * (i % 2 === 0 ? 1 : 3), 0);
  return `${twelve}${String((10 - (sum % 10)) % 10)}`;
};
const BARCODE = ean13(EAN);
let S: { id: string; bins: string[] };
let D: { id: string; bins: string[] };

const db = () => app.diContainer.resolve('db');
const summary = (warehouseId: string) =>
  db().wmsStockSummary.findUniqueOrThrow({
    where: { warehouseId_variantId: { warehouseId, variantId: A } },
  });

const makeWarehouse = async (name: string, pin: string) => {
  const id = data<{ id: string }>(
    await call(app, 'POST', '/admin/warehouses', admin, {
      code: randomCode('tr'),
      name,
      type: 'DEPOT',
      addressLine: 'Plot 9, Industrial Estate',
      city: 'Eluru',
      district: 'Eluru',
      stateCode: '37',
      pinCode: pin,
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
    generateBins: { count: 2, maxWeightKg: 3000, volumeM3: 10 },
  });
  const bins = data<{ id: string }[]>(
    await call(app, 'GET', `/admin/warehouses/${id}/bins?limit=10`, admin),
  ).map((b) => b.id);
  return { id, bins };
};

const release = async (warehouseId: string, batchId: string) => {
  const r = await call(app, 'POST', '/wms/stock/quality/release', admin, { warehouseId, batchId });
  expect(r.statusCode, r.body).toBe(200);
};

interface Transfer {
  id: string;
  trNo: string;
  status: string;
  version: number;
  claimedUnits: number;
  lines: {
    lineNo: number;
    qty: number;
    batchNo: string;
    batchId: string;
    scannedOutQty: number;
    openQty: number;
  }[];
}
const view = async (id: string) =>
  data<Transfer>(await call(app, 'GET', `/wms/stock/transfers/${id}`, admin));

/** Request → submit → approve (another admin) → dispatch: a PICKING transfer. */
const pickList = async (qty: number) => {
  const req = data<{ id: string }>(
    await call(app, 'POST', '/wms/stock/restock-requests', admin, {
      type: 'TRANSFER',
      destWarehouseId: D.id,
      sourceWarehouseId: S.id,
      requiredBy: '2026-12-31',
      notes: 'Depot short before the season',
      lines: [{ variantId: A, requestedQty: qty }],
    }),
  );
  await call(app, 'POST', `/wms/stock/restock-requests/${req.id}/submit`, admin);
  await call(app, 'POST', `/admin/wms/stock/restock-requests/${req.id}/approve`, admin2);
  const sent = await call(app, 'POST', `/wms/stock/restock-requests/${req.id}/dispatch`, admin, {});
  expect(sent.statusCode, sent.body).toBe(201);
  return { requestId: req.id, tr: data<Transfer>(sent) };
};

describe.skipIf(DB_URL === undefined)('D-77 W12 transfers (Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await db().wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    inventoryCutover.mode = 'WMS';
    productFacts.set(A, {
      variantId: A,
      productId: randomUUID(),
      sku: `TF-${A.slice(0, 4)}`,
      barcode: BARCODE,
      productName: 'Grower Feed 50 kg',
      variantName: 'Grower Feed 50 kg',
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
    S = await makeWarehouse('IT D77 Source', '534001');
    D = await makeWarehouse('IT D77 Dest', '534002');
    // Different GSTINs → stock-transfer invoice.
    await db().wmsWarehouse.update({ where: { id: S.id }, data: { gstin: '37AAAAA0000A1Z5' } });
    await db().wmsWarehouse.update({ where: { id: D.id }, data: { gstin: '29AAAAA0000A1Z5' } });
    const r = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      admin,
      {
        warehouseId: S.id,
        lines: [
          {
            variantId: A,
            batchNo: `X1-${TAG}`,
            expiryDate: '2027-06-01',
            qty: 40,
            binId: S.bins[0],
          },
          {
            variantId: A,
            batchNo: `X2-${TAG}`,
            expiryDate: '2027-02-01',
            qty: 30,
            binId: S.bins[1],
          },
        ],
      },
      { 'idempotency-key': randomUUID() },
    );
    expect(r.statusCode, r.body).toBe(201);
    for (const l of data<{ lines: { batchId: string }[] }>(r).lines) await release(S.id, l.batchId);
    await db().wmsVariantProjection.update({ where: { variantId: A }, data: { mrp: '120.00' } });
  });
  afterAll(async () => {
    await app.close();
  });

  it('pick → scans (race-safe) → short scan-out → STI + e-way → receive with damage → claim → complete', async () => {
    const before = (await summary(S.id)).available;
    const { tr } = await pickList(12);
    expect(tr.status).toBe('PICKING');
    expect(tr.lines).toHaveLength(1);
    expect(tr.lines[0]?.batchNo).toBe(`X2-${TAG}`); // FEFO
    expect((await summary(S.id)).available).toBe(before - 12);

    const preview = await call(
      app,
      'GET',
      `/wms/stock/transfers/preview?sourceWarehouseId=${S.id}&destWarehouseId=${D.id}&variantId=${A}`,
      admin,
    );
    expect(preview.statusCode, preview.body).toBe(200);

    // Wrong batch (GS1 with the other lot) is refused and logged.
    const wrong = await call(app, 'POST', `/wms/stock/transfers/${tr.id}/scan/out`, admin, {
      code: `(01)0${BARCODE}(10)X1-${TAG}`,
    });
    expect(errorOf(wrong).details?.reason).toBe('WRONG_BATCH');
    expect(
      await db().wmsAuditLog.count({ where: { targetId: tr.id, action: 'transfer.scan_refused' } }),
    ).toBe(1);

    // 10 parallel one-unit scans: all fit (10 ≤ 12); a 5-unit scan then overflows.
    const scans = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `/wms/stock/transfers/${tr.id}/scan/out`, admin, { code: BARCODE }),
      ),
    );
    expect(scans.map((s) => s.statusCode)).toEqual(Array(10).fill(200));
    const over = await call(app, 'POST', `/wms/stock/transfers/${tr.id}/scan/out`, admin, {
      code: BARCODE,
      qty: 5,
    });
    expect(errorOf(over).details?.reason).toBe('OVER_SCAN');
    expect((await view(tr.id)).lines[0]?.scannedOutQty).toBe(10);

    // Two units not scanned: a reason is required, then they go back to their bin.
    let cur = await view(tr.id);
    expect(
      errorOf(
        await call(app, 'POST', `/wms/stock/transfers/${tr.id}/scan-out`, admin, {
          expectedVersion: cur.version,
        }),
      ).details?.reason,
    ).toBe('REASON_REQUIRED');
    const ready = await call(app, 'POST', `/wms/stock/transfers/${tr.id}/scan-out`, admin, {
      reason: 'Two bags torn at pick',
      expectedVersion: cur.version,
    });
    expect(ready.statusCode, ready.body).toBe(200);
    cur = data<Transfer>(ready);
    expect(cur.status).toBe('READY');
    expect(cur.lines[0]?.qty).toBe(10);
    expect((await summary(S.id)).available).toBe(before - 10);

    // Documents: different GSTIN → STI with 5 % GST; one issued at a time (5 parallel → 1).
    const issued = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(app, 'POST', `/wms/stock/transfers/${tr.id}/documents`, admin, {}),
      ),
    );
    expect(issued.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(issued.filter((r) => r.statusCode === 409)).toHaveLength(4);
    const doc = data<{
      id: string;
      kind: string;
      docNo: string;
      valuePaise: number;
      taxPaise: number;
      ewayRequired: boolean;
    }>(issued.find((r) => r.statusCode === 201) ?? issued[0]!);
    expect(doc).toMatchObject({
      kind: 'STI',
      valuePaise: 120_000,
      taxPaise: 6_000,
      ewayRequired: false,
    });
    expect(doc.docNo).toMatch(/^STI-\d{4}-\d{4}$/);
    const pdf = await call(
      app,
      'GET',
      `/wms/stock/transfers/${tr.id}/documents/${doc.id}/pdf`,
      admin,
    );
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    const eway = (no: string) =>
      call(app, 'POST', `/wms/stock/transfers/${tr.id}/documents/${doc.id}/eway`, admin, {
        ewayNo: no,
      });
    expect((await eway('12345')).statusCode).toBe(422);
    expect((await eway('1234567890123')).statusCode).toBe(422);
    // 14 digits from 1 Jan 2027: the transfer document and the e-way register both hold it.
    expect((await eway('12345678901234')).statusCode).toBe(200);
    expect(
      await db().wmsEwayBill.count({ where: { subjectId: doc.id, ewbNo: '12345678901234' } }),
    ).toBe(1);
    expect(errorOf(await eway('123456789013')).details?.reason).toBe('EWAY_SET');
    // Issued documents are immutable in the database too.
    await expect(
      db().wmsTransferDoc.update({ where: { id: doc.id }, data: { valuePaise: 1n } }),
    ).rejects.toThrow();
    const cancelled = await call(
      app,
      'POST',
      `/wms/stock/transfers/${tr.id}/documents/${doc.id}/cancel`,
      admin,
      { reason: 'Wrong vehicle on the e-way bill' },
    );
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    const reissued = await call(app, 'POST', `/wms/stock/transfers/${tr.id}/documents`, admin, {});
    expect(reissued.statusCode).toBe(201);
    const sti = data<{ id: string }>(reissued).id;
    const inBooks = async () =>
      (await feedRows<{ id: string }>(app, 'transfer-invoices')).filter((d) =>
        [doc.id, sti].includes(d.id),
      );
    // It can still be cancelled: not in the books yet.
    expect(await inBooks()).toEqual([]);

    // Destination: no FarmX trip → received from READY; 7 good, 2 damaged, close (1 short).
    const scanIn = await call(app, 'POST', `/wms/stock/transfers/${tr.id}/scan/in`, admin, {
      code: BARCODE,
      qty: 7,
    });
    expect(scanIn.statusCode, scanIn.body).toBe(200);
    const got = await call(app, 'POST', `/wms/stock/transfers/${tr.id}/receive`, admin, {
      lines: [{ lineNo: 1, receivedQty: 7, damagedQty: 2 }],
      close: true,
      notes: 'Two bags wet, one missing',
    });
    expect(got.statusCode, got.body).toBe(200);
    cur = data<Transfer>(got);
    expect(cur).toMatchObject({ status: 'RECEIVED', claimedUnits: 3 });
    expect(cur.lines[0]?.openQty).toBe(0);
    // D-84: the goods arrived, so the invoice stays and goes to the books.
    expect(
      errorOf(
        await call(app, 'POST', `/wms/stock/transfers/${tr.id}/documents/${sti}/cancel`, admin, {
          reason: 'Too late to cancel',
        }),
      ).details?.reason,
    ).toBe('INVALID_STATE');
    expect(await inBooks()).toMatchObject([
      {
        id: sti,
        trNo: tr.trNo,
        sourceWarehouseId: S.id,
        destWarehouseId: D.id,
        sourceGstin: '37AAAAA0000A1Z5',
        destGstin: '29AAAAA0000A1Z5',
        valuePaise: 120_000,
        taxPaise: 6_000,
      },
    ]);
    const receipt = await db().wmsReceipt.findFirstOrThrow({ where: { transferId: tr.id } });
    expect(
      await db().wmsFloorTask.count({ where: { receiptId: receipt.id, kind: 'PUTAWAY' } }),
    ).toBe(1);
    expect(
      errorOf(
        await call(app, 'POST', `/wms/stock/transfers/${tr.id}/complete`, admin, {
          expectedVersion: cur.version,
        }),
      ).details?.reason,
    ).toBe('CLAIM_OPEN');

    // Claim: auto-drafted; SoD; 10 parallel approvals → one moves the stock.
    const claims = data<
      {
        id: string;
        status: string;
        shortUnits: number;
        damagedUnits: number;
        auto: boolean;
        version: number;
      }[]
    >(await call(app, 'GET', `/admin/wms/stock/transfer-claims?transferId=${tr.id}`, admin));
    expect(claims).toHaveLength(1);
    const claim = claims[0]!;
    expect(claim).toMatchObject({ status: 'DRAFT', shortUnits: 1, damagedUnits: 2, auto: true });
    const sub = await call(app, 'POST', `/wms/stock/transfer-claims/${claim.id}/submit`, admin, {
      expectedVersion: claim.version,
    });
    expect(sub.statusCode, sub.body).toBe(200);
    const v = data<{ version: number }>(sub).version;
    const damagedBefore = (await summary(D.id)).damaged;
    const decided = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `/admin/wms/stock/transfer-claims/${claim.id}/approve`, admin2, {
          expectedVersion: v,
        }),
      ),
    );
    expect(decided.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(decided.filter((r) => r.statusCode === 409)).toHaveLength(9);
    expect((await summary(D.id)).damaged).toBe(damagedBefore + 2);
    expect(
      await db().wmsStockMovement.count({
        where: { refId: tr.id, toStatus: 'WRITTEN_OFF', warehouseId: D.id },
      }),
    ).toBe(1);
    // D-84: the carrier is liable. The missing unit is a loss with a claim, the damaged two a claim now
    // and a loss when they are written off.
    const losses = await feedRows<{ no: string; kind: string; lines: object[] }>(
      app,
      'stock-losses',
    );
    const claimNo = (await db().wmsTransferClaim.findUniqueOrThrow({ where: { id: claim.id } }))
      .claimNo;
    expect(
      losses.filter((l) => l.no === claimNo).sort((a, b) => a.kind.localeCompare(b.kind)),
    ).toMatchObject([
      {
        kind: 'CLAIM',
        warehouseId: D.id,
        costAt: S.id,
        borneBy: 'LOGISTICS',
        lines: [{ variantId: A, qty: 2, gstRateBp: 500 }],
      },
      {
        kind: 'LOSS',
        warehouseId: D.id,
        costAt: S.id,
        borneBy: 'LOGISTICS',
        lines: [{ variantId: A, qty: 1, gstRateBp: 500 }],
      },
    ]);

    // Completion waits for QC at the destination.
    cur = await view(tr.id);
    expect(
      errorOf(
        await call(app, 'POST', `/wms/stock/transfers/${tr.id}/complete`, admin, {
          expectedVersion: cur.version,
        }),
      ).details?.reason,
    ).toBe('QC_PENDING');
    await release(D.id, cur.lines[0]!.batchId);
    const done = await call(app, 'POST', `/wms/stock/transfers/${tr.id}/complete`, admin, {
      expectedVersion: cur.version,
    });
    expect(done.statusCode, done.body).toBe(200);
    expect(data<Transfer>(done).status).toBe('COMPLETED');
    const tl = data<{
      milestones: { key: string; at: string | null }[];
      claims: unknown[];
      documents: unknown[];
    }>(await call(app, 'GET', `/wms/stock/transfers/${tr.id}/timeline`, admin));
    expect(tl.milestones.find((m) => m.key === 'COMPLETED')?.at).toBeTruthy();
    expect(tl.documents).toHaveLength(2);
    const k = data<Record<string, number>>(
      await call(app, 'GET', `/wms/stock/transfers/kpis?warehouseId=${D.id}`, admin),
    );
    expect(k.receivedToday).toBeGreaterThanOrEqual(1);
    // D-78 C47 / N17
    expect(k.total).toBeGreaterThanOrEqual(1);
    expect(k.completed).toBeGreaterThanOrEqual(1);
    expect((k as unknown as { delta: { basis: string } }).delta.basis).toBe('PREVIOUS_PERIOD');
    const row = data<
      { id: string; type: string; itemsCount: number; firstProduct: { sku: string } | null }[]
    >(await call(app, 'GET', `/wms/stock/transfers?warehouseId=${D.id}&type=REFILL`, admin)).find(
      (x) => x.id === tr.id,
    );
    expect(row).toMatchObject({ type: 'REFILL', itemsCount: 1 });
    expect(row?.firstProduct?.sku).toBeTruthy();
    expect(
      data<unknown[]>(
        await call(app, 'GET', `/wms/stock/transfers?warehouseId=${D.id}&type=ENGINE`, admin),
      ).some((x) => (x as { id: string }).id === tr.id),
    ).toBe(false);
    const an = data<{
      trend: { inUnits: number }[];
      byType: { type: string }[];
      topProducts: unknown[];
      byWarehouse: { warehouse: { id: string } }[];
    }>(await call(app, 'GET', `/wms/stock/transfers/analytics?warehouseId=${D.id}`, admin));
    expect(an.trend.reduce((n, x) => n + x.inUnits, 0)).toBeGreaterThan(0);
    expect(an.byType.map((x) => x.type)).toContain('REFILL');
    expect(an.byWarehouse.map((x) => x.warehouse.id)).toContain(S.id);
    expect(
      (await call(app, 'GET', `/wms/stock/transfers/kpis?from=2026-02-01&to=2026-01-01`, admin))
        .statusCode,
    ).toBe(422);
  });

  it('cancel before departure: stock back to its bin, request re-opens; 10 parallel cancels → 1', async () => {
    const before = (await summary(S.id)).available;
    const { requestId, tr } = await pickList(5);
    expect((await summary(S.id)).available).toBe(before - 5);
    const res = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `/wms/stock/transfers/${tr.id}/cancel`, admin, {
          reason: 'Destination got a vendor delivery',
          expectedVersion: tr.version,
        }),
      ),
    );
    expect(
      res.filter((r) => r.statusCode === 200),
      res.map((r) => r.body.slice(0, 200)).join('\n'),
    ).toHaveLength(1);
    expect(res.filter((r) => r.statusCode === 409)).toHaveLength(9);
    expect((await summary(S.id)).available).toBe(before);
    expect((await view(tr.id)).status).toBe('CANCELLED');
    expect(
      data<{ status: string }>(
        await call(app, 'GET', `/wms/stock/restock-requests/${requestId}`, admin),
      ).status,
    ).toBe('APPROVED');
  });

  it('lanes + engine: one rule per lane, one suggestion per day, approve creates one request under a race', async () => {
    const body = {
      sourceWarehouseId: S.id,
      destWarehouseId: D.id,
      variantId: A,
      sourceMinQty: 5,
      destReorderPoint: 100,
      ruleType: 'REORDER_POINT',
    };
    const made = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(app, 'POST', '/admin/wms/stock/transfer-lanes', admin, body),
      ),
    );
    expect(made.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(
      made.filter((r) => r.statusCode === 409 && errorOf(r).details?.reason === 'LANE_EXISTS'),
    ).toHaveLength(4);
    const lane = data<{ id: string; version: number; destTargetQty: number }>(
      made.find((r) => r.statusCode === 201) ?? made[0]!,
    );
    expect(lane.destTargetQty).toBe(200);
    expect(
      (await call(app, 'POST', '/admin/wms/stock/transfer-lanes', staff(['inventory.view']), body))
        .statusCode,
    ).toBe(403);

    const first = data<{ suggested: number }>(
      await call(app, 'POST', '/admin/wms/stock/replenishment/run', admin, {}),
    );
    expect(first.suggested).toBeGreaterThanOrEqual(1);
    expect(
      data<{ suggested: number }>(
        await call(app, 'POST', '/admin/wms/stock/replenishment/run', admin, {}),
      ).suggested,
    ).toBe(0);
    const open = data<{ id: string; laneId: string; suggestedQty: number }[]>(
      await call(
        app,
        'GET',
        `/admin/wms/stock/replenishment/suggestions?warehouseId=${D.id}&status=OPEN`,
        admin,
      ),
    ).find((s) => s.laneId === lane.id);
    expect(open?.suggestedQty).toBeGreaterThan(0);
    const approvals = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(
          app,
          'POST',
          `/admin/wms/stock/replenishment/suggestions/${open!.id}/approve`,
          admin,
          {},
        ),
      ),
    );
    expect(approvals.filter((r) => r.statusCode === 200)).toHaveLength(1);
    const s = await db().wmsReplenishmentSuggestion.findUniqueOrThrow({ where: { id: open!.id } });
    expect(s.status).toBe('APPROVED');
    expect(
      await db().wmsRestockRequest.count({
        where: { destWarehouseId: D.id, notes: { startsWith: 'Replenishment engine' } },
      }),
    ).toBe(1);
    const rq = await db().wmsRestockRequest.findUniqueOrThrow({
      where: { id: s.restockRequestId! },
    });
    expect(rq.status).toBe('PENDING_APPROVAL');

    expect(
      (
        await call(app, 'PATCH', `/admin/wms/stock/transfer-lanes/${lane.id}`, admin, {
          destReorderPoint: 90,
          expectedVersion: lane.version + 3,
        })
      ).statusCode,
    ).toBe(409);
    const upd = await call(app, 'PATCH', `/admin/wms/stock/transfer-lanes/${lane.id}`, admin, {
      destReorderPoint: 90,
      expectedVersion: lane.version,
    });
    expect(upd.statusCode, upd.body).toBe(200);
    const del = await call(
      app,
      'DELETE',
      `/admin/wms/stock/transfer-lanes/${lane.id}?expectedVersion=${lane.version + 1}`,
      admin,
    );
    expect(del.statusCode, del.body).toBe(204);
  });
});
