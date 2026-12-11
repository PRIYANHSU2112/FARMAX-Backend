import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { toVendors, toWriteOff } from '../../src/features/stock/stock.metrics.js';
import { DB_URL, buildTestApp, call, data, staff } from './harness.js';

/** D-76 P5: COA copy order (certSeq), K3, K5, K14, stock risk, vendor facts, stock-outs, depth. */
let app: FastifyInstance;
const NODE = randomUUID();
const ROOT = randomUUID();
const db = () => app.diContainer.resolve('db');
const repo = () => app.diContainer.resolve('stockMetricsRepository');
const DAY = 86_400_000;
const istDay = (offset: number) =>
  new Date(Date.now() + 330 * 60_000 + offset * DAY).toISOString().slice(0, 10);
const T = istDay(0);

const variant = async (o: { mrp?: number; active?: boolean } = {}) => {
  const variantId = randomUUID();
  await db().wmsVariantProjection.create({
    data: {
      variantId,
      productId: randomUUID(),
      sku: `SKU-${variantId.slice(0, 8)}`,
      name: 'Test SKU',
      variantName: '1 kg',
      brandId: randomUUID(),
      categoryId: ROOT,
      rootCategoryId: ROOT,
      packLabel: '1 kg Bag',
      mrp: o.mrp ?? null,
      isActive: o.active ?? true,
    },
  });
  return variantId;
};
const batch = async (
  variantId: string,
  o: { expiry?: string; vendorId?: string; status?: string } = {},
) =>
  (
    await db().wmsBatch.create({
      data: {
        variantId,
        batchNo: `B-${randomUUID().slice(0, 8)}`,
        expiryDate: o.expiry === undefined ? null : new Date(`${o.expiry}T00:00:00Z`),
        vendorId: o.vendorId ?? null,
        certificateStatus: (o.status ?? 'NONE') as never,
      },
    })
  ).id;
const move = (m: {
  variantId: string;
  batchId: string;
  type: string;
  from?: string;
  to?: string;
  qty: number;
  at: string;
  owner?: string;
  refType?: string;
}) =>
  db().wmsStockMovement.create({
    data: {
      warehouseId: NODE,
      variantId: m.variantId,
      batchId: m.batchId,
      ownerType: (m.owner ?? 'FARMX') as never,
      type: m.type as never,
      fromStatus: (m.from ?? null) as never,
      toStatus: (m.to ?? null) as never,
      qty: m.qty,
      refType: m.refType ?? 'STATUS',
      createdAt: new Date(m.at),
    },
  });

describe.skipIf(DB_URL === undefined)('D-76 P5 warehouse stock metrics against Postgres', () => {
  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });

  it('certificate copy: an older certSeq never wins; an event without certSeq still applies', async () => {
    const q = app.diContainer.resolve('stockQualityRepository');
    const id = await batch(await variant());
    const tx = db() as never;
    await q.setCertificate(tx, id, 'VALID', 'COA-2', 5);
    await q.setCertificate(tx, id, 'EXPIRED', 'COA-1', 3);
    expect(await db().wmsBatch.findUnique({ where: { id } })).toMatchObject({
      certificateStatus: 'VALID',
      coaRef: 'COA-2',
      certSeq: 5,
    });
    await q.setCertificate(tx, id, 'REJECTED', null);
    expect(await db().wmsBatch.findUnique({ where: { id } })).toMatchObject({
      certificateStatus: 'REJECTED',
      certSeq: 5,
    });
  });

  it('K3: COA-needing batches only; snapshot per consignment by node; coa_view only', async () => {
    const q = app.diContainer.resolve('stockQuality');
    const needs = await variant();
    await db().wmsQualityPolicy.create({
      data: { variantId: needs, holdOnReceipt: true, releaseMode: 'COA_REVIEW' },
    });
    const valid = await batch(needs, { status: 'VALID' });
    const sample = await batch(needs, { status: 'SAMPLE_REFERENCE' });
    const free = await batch(await variant());
    const tx = db() as never;
    expect(await q.coaComplete(tx, [valid])).toBe(true);
    expect(await q.coaComplete(tx, [valid, sample])).toBe(false);
    expect(await q.coaComplete(tx, [free])).toBeNull();
    expect(await q.coaComplete(tx, [valid, free])).toBe(true);

    for (const coaComplete of [true, false, null])
      await db().wmsShipment.create({
        data: {
          shipmentNo: `SHP-${randomUUID().slice(0, 12)}`,
          orderId: randomUUID(),
          warehouseId: NODE,
          status: 'DELIVERED',
          deliveredAt: new Date(),
          coaComplete,
        },
      });
    const res = await call(
      app,
      'GET',
      `/admin/wms/metrics/coa?from=${T}&to=${T}`,
      staff(['traceability.coa_view']),
    );
    expect(res.statusCode, res.body).toBe(200);
    const body = data<{
      byNode: { warehouseId: string; consignments: number; complete: number; pct: number }[];
    }>(res);
    expect(body.byNode.find((n) => n.warehouseId === NODE)).toEqual({
      warehouseId: NODE,
      consignments: 2,
      complete: 1,
      pct: 50,
    });
    const denied = await call(
      app,
      'GET',
      `/admin/wms/metrics/coa?from=${T}&to=${T}`,
      staff(['reports.view']),
    );
    expect(denied.statusCode).toBe(403);
  });

  it('K5: FarmX-paid write-offs at the last accepted PO rate; expired SOR and receipt rejects left out', async () => {
    const v = await variant();
    const b = await batch(v);
    const at = new Date().toISOString();
    await move({
      variantId: v,
      batchId: b,
      type: 'WRITE_OFF',
      from: 'DAMAGED',
      to: 'WRITTEN_OFF',
      qty: 4,
      at,
    });
    await move({
      variantId: v,
      batchId: b,
      type: 'WRITE_OFF',
      from: 'QUARANTINED',
      to: 'WRITTEN_OFF',
      qty: 3,
      at,
      refType: 'DSP',
    });
    await move({
      variantId: v,
      batchId: b,
      type: 'WRITE_OFF',
      from: 'EXPIRED',
      to: 'WRITTEN_OFF',
      qty: 5,
      at,
      owner: 'SOR',
    });
    await move({
      variantId: v,
      batchId: b,
      type: 'WRITE_OFF',
      from: 'DAMAGED',
      to: 'WRITTEN_OFF',
      qty: 2,
      at,
      owner: 'SOR',
    });
    await move({
      variantId: v,
      batchId: b,
      type: 'ADJUSTMENT',
      from: 'AVAILABLE',
      to: 'WRITTEN_OFF',
      qty: 1,
      at,
      owner: 'SOR',
    });
    const po = await db().wmsRestockRequest.create({
      data: {
        requestNo: `RR-${randomUUID().slice(0, 10)}`,
        type: 'PROCUREMENT',
        destWarehouseId: NODE,
        requiredBy: new Date(),
        periodMonth: new Date(),
        createdBy: randomUUID(),
        poNo: `PO-${randomUUID().slice(0, 8)}`,
        poIssuedAt: new Date(),
        lines: {
          create: [{ variantId: v, requestedQty: 10, unitPrice: '125.50', acceptedQty: 10 }],
        },
      },
    });
    expect(po.poNo).not.toBeNull();
    const now = new Date();
    const rows = (
      await repo().writeOffs(new Date(now.getTime() - DAY), new Date(now.getTime() + DAY))
    ).filter((r) => r.warehouseId === NODE);
    const costs = await app.diContainer.resolve('restockService').lastCosts([NODE], [v]);
    expect(costs.get(`${NODE}:${v}`)).toBe('125.50');
    const r = toWriteOff({ from: T, to: T }, rows, [], costs, now.toISOString());
    expect(r.metrics.find((m) => m.key === 'k5')).toMatchObject({
      value: 502,
      numerator: 3,
      state: 'DANGER',
    });
    expect(r.metrics.find((m) => m.key === 'unvaluedUnits')?.value).toBe(3);

    const ok = await call(
      app,
      'GET',
      `/admin/wms/metrics/write-off?from=${T}&to=${T}`,
      staff(['reports.view']),
    );
    expect(ok.statusCode, ok.body).toBe(200);
    expect(
      (
        await call(
          app,
          'GET',
          `/admin/wms/metrics/write-off?from=${T}&to=${T}`,
          staff(['inventory.view']),
        )
      ).statusCode,
    ).toBe(403);
  });

  it('K14: sold while 90–30 days were left ÷ units that entered the zone and finished', async () => {
    const v = await variant();
    // Expiry 2033-07-19: zone 2033-04-20 … 2033-06-19 (India days); deltas, as reruns add batches.
    const before = await repo().nearExpirySold('2033-06-19', '2033-06-19');
    const later = await repo().nearExpirySold('2033-06-20', '2033-06-30');
    const b = await batch(v, { expiry: '2033-07-19' });
    await move({
      variantId: v,
      batchId: b,
      type: 'RECEIPT',
      from: 'RECEIVED',
      to: 'AVAILABLE',
      qty: 100,
      at: '2033-02-01T06:00:00Z',
    });
    await move({
      variantId: v,
      batchId: b,
      type: 'ISSUE',
      from: 'PACKED',
      to: 'DISPATCHED',
      qty: 20,
      at: '2033-03-01T06:00:00Z',
    });
    await move({
      variantId: v,
      batchId: b,
      type: 'ISSUE',
      from: 'PACKED',
      to: 'DISPATCHED',
      qty: 30,
      at: '2033-05-01T06:00:00Z',
    });
    await move({
      variantId: v,
      batchId: b,
      type: 'WRITE_OFF',
      from: 'DAMAGED',
      to: 'WRITTEN_OFF',
      qty: 5,
      at: '2033-05-10T06:00:00Z',
    });
    await move({
      variantId: v,
      batchId: b,
      type: 'ISSUE',
      from: 'PACKED',
      to: 'DISPATCHED',
      qty: 10,
      at: '2033-06-25T06:00:00Z',
    });
    const after = await repo().nearExpirySold('2033-06-19', '2033-06-19');
    expect({
      sold: after.sold - before.sold,
      left: after.left - before.left,
      remaining: after.remaining - before.remaining,
    }).toEqual({ sold: 30, left: 5, remaining: 45 });
    expect(await repo().nearExpirySold('2033-06-20', '2033-06-30')).toEqual(later);
  });

  it('SOR sell-through by age of the receipt (rejects excluded, issued capped)', async () => {
    const v = await variant();
    const old = await batch(v);
    const young = await batch(v);
    const asOf = new Date('2035-01-01T00:00:00Z');
    const count = async () => new Map((await repo().sellThrough(asOf)).map((b) => [b.band, b]));
    const before = await count();
    await move({
      variantId: v,
      batchId: old,
      type: 'RECEIPT',
      from: 'RECEIVED',
      to: 'QC_HOLD',
      qty: 50,
      at: '2034-09-01T06:00:00Z',
      owner: 'SOR',
    });
    await move({
      variantId: v,
      batchId: old,
      type: 'RECEIPT',
      from: 'RECEIVED',
      to: 'QUARANTINED',
      qty: 10,
      at: '2034-09-01T06:00:00Z',
      owner: 'SOR',
    });
    await move({
      variantId: v,
      batchId: old,
      type: 'ISSUE',
      from: 'PACKED',
      to: 'DISPATCHED',
      qty: 20,
      at: '2034-10-01T06:00:00Z',
      owner: 'SOR',
    });
    await move({
      variantId: v,
      batchId: young,
      type: 'RECEIPT',
      from: 'RECEIVED',
      to: 'QC_HOLD',
      qty: 40,
      at: '2034-12-20T06:00:00Z',
      owner: 'SOR',
    });
    const after = await count();
    const delta = (band: string) => ({
      received: (after.get(band)?.received ?? 0) - (before.get(band)?.received ?? 0),
      issued: (after.get(band)?.issued ?? 0) - (before.get(band)?.issued ?? 0),
    });
    expect(delta('D0_30')).toEqual({ received: 40, issued: 0 });
    expect(delta('D91_180')).toEqual({ received: 50, issued: 20 });
    expect(delta('D31_60')).toEqual({ received: 0, issued: 0 });
  });

  it('positions: ladder tier, SOR flagged and due for return (deltas)', async () => {
    const now = new Date();
    const before = await repo().positions(T, now);
    const v = await variant({ mrp: 100 });
    const sor = await batch(v);
    const own = await batch(v);
    await db().wmsStockPosition.create({
      data: {
        warehouseId: NODE,
        variantId: v,
        batchId: sor,
        ownerType: 'SOR',
        available: 10,
        expiryDate: new Date(`${istDay(20)}T00:00:00Z`),
        receivedAt: new Date(now.getTime() - 200 * DAY),
      },
    });
    await db().wmsStockPosition.create({
      data: {
        warehouseId: NODE,
        variantId: v,
        batchId: own,
        ownerType: 'FARMX',
        available: 7,
        expiryDate: new Date(`${istDay(75)}T00:00:00Z`),
        receivedAt: new Date(now.getTime() - 5 * DAY),
      },
    });
    const after = await repo().positions(T, now);
    const d = (k: keyof typeof after) => Number(after[k]) - Number(before[k]);
    expect(d('t3Units')).toBe(10);
    expect(d('t3Value')).toBe(1000);
    expect(d('t1Units')).toBe(7);
    expect(d('sorFlaggedUnits')).toBe(10);
    expect(d('sorUnsoldUnits')).toBe(0);
    expect(d('dueUnits')).toBe(10);
    expect(d('deadUnits')).toBe(10); // no issue ever, received 200 days ago
  });

  it('nightly rollup ×5 in parallel: one stock-out row per SKU-day; vendor facts from issued lots', async () => {
    const vendorId = (
      await db().wmsVendor.create({
        data: { code: `V${randomUUID().slice(0, 8)}`, name: 'Godavari Agro' },
      })
    ).id;
    const v = await variant();
    const out = await variant();
    await db().wmsStockSummary.create({
      data: { warehouseId: NODE, variantId: out, available: 0, lastMovementAt: new Date() },
    });
    const b = await batch(v, { vendorId });
    const dispatchedAt = new Date(Date.now() - DAY);
    const sh = await db().wmsShipment.create({
      data: {
        shipmentNo: `SHP-${randomUUID().slice(0, 12)}`,
        orderId: randomUUID(),
        warehouseId: NODE,
        status: 'DELIVERED',
        dispatchedAt,
        lines: { create: [{ lineNo: 1, variantId: v, qty: 4, unitPrice: '250.00' }] },
      },
    });
    await db().wmsLotAllocation.create({
      data: {
        shipmentId: sh.id,
        lineNo: 1,
        warehouseId: NODE,
        variantId: v,
        positionId: randomUUID(),
        batchId: b,
        qty: 4,
        status: 'ISSUED',
      },
    });
    const metrics = app.diContainer.resolve('stockMetrics');
    await Promise.all(Array.from({ length: 5 }, () => metrics.rollup()));
    const outs = await db().wmsStockoutDay.findMany({ where: { warehouseId: NODE } });
    expect(outs).toEqual([
      { day: new Date(`${istDay(-1)}T00:00:00Z`), warehouseId: NODE, variantId: out },
    ]);
    expect((await repo().stockoutsNow(new Date())).find((r) => r.warehouseId === NODE)?.skus).toBe(
      1,
    );

    const month = new Date(dispatchedAt.getTime() + 330 * 60_000).toISOString().slice(0, 7);
    const facts = await db().wmsVendorMonthFact.findMany({ where: { vendorId } });
    expect(
      facts.map((f) => ({
        units: f.units,
        gmv: f.gmv.toFixed(2),
        month: f.month.toISOString().slice(0, 7),
      })),
    ).toEqual([{ units: 4, gmv: '1000.00', month }]);
    const report = toVendors(
      month,
      await repo().vendorFacts(`${month}-01`),
      await repo().vendorFirsts(),
      '',
    );
    expect(report.top.find((t) => t.vendorId === vendorId)).toMatchObject({
      name: 'Godavari Agro',
      gmv: 1000,
    });

    const res = await call(
      app,
      'GET',
      `/admin/wms/metrics/vendors?month=${month}`,
      staff(['vendors.view']),
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(
      (await call(app, 'GET', `/admin/wms/metrics/vendors`, staff(['inventory.view']))).statusCode,
    ).toBe(403);
  });

  it('depth: the PINs of a node share its in-stock SKUs per root category; stock-risk answers', async () => {
    const v = await variant();
    await db().wmsStockSummary.create({ data: { warehouseId: NODE, variantId: v, available: 5 } });
    const area = await db().wmsServiceArea.create({
      data: { warehouseId: NODE, kind: 'IMPORTED' },
    });
    const pin = `9${String(Math.floor(Math.random() * 1e5)).padStart(5, '0')}`;
    await db().wmsServiceAreaPin.create({
      data: { warehouseId: NODE, pinCode: pin, areaId: area.id, priorityRank: 10 },
    });
    const sets = await app.diContainer.resolve('serviceAreasService').pinNodeSets();
    expect(sets.find((s) => s.samplePins.includes(pin))?.nodes).toEqual([NODE]);
    const stock = (await repo().inStock()).find(
      (r) => r.warehouseId === NODE && r.rootCategoryId === ROOT,
    );
    expect(stock?.variantIds).toContain(v);

    const depth = await call(app, 'GET', '/admin/wms/metrics/depth', staff(['catalogue.view']));
    expect(depth.statusCode, depth.body).toBe(200);
    const risk = await call(
      app,
      'GET',
      `/admin/wms/metrics/stock-risk?from=${T}&to=${T}`,
      staff(['inventory.view']),
    );
    expect(risk.statusCode, risk.body).toBe(200);
    expect(
      (
        await call(
          app,
          'GET',
          `/admin/wms/metrics/stock-risk?from=${T}&to=${T}`,
          staff(['reports.view']),
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await call(
          app,
          'GET',
          `/wms/metrics/stock-risk?from=${T}&to=${T}`,
          staff(['inventory.view']),
        )
      ).statusCode,
    ).toBe(404);
  });
});
