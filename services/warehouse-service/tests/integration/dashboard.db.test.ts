import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { asValue } from 'awilix';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, productFacts, randomCode, staff } from './harness.js';

/** D-74 Phase 5: movement-daily rebuild, dashboard KPIs (MRP basis, ETag, Redis down), alerts lifecycle. */
let app: FastifyInstance;
let W = '';
let BIN = '';
const A = randomUUID();
const mgr = staff([
  'warehouse.view',
  'warehouse.create',
  'warehouse.configure',
  'inventory.view',
  'inventory.configure',
  'inventory.receive',
  'quality.hold_release',
  'inventory.exception_raise',
]);
const viewer = staff(['warehouse.view', 'inventory.view']);
const idem = () => ({ 'idempotency-key': randomUUID() });
const db = () => app.diContainer.resolve('db');
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

interface Alert {
  id: string;
  type: string;
  status: string;
  subject: { id: string };
}

const receive = async (batchNo: string, qty: number) => {
  const rc = await call(
    app,
    'POST',
    '/admin/wms/stock/receipts',
    mgr,
    {
      warehouseId: W,
      lines: [{ variantId: A, batchNo, expiryDate: '2027-09-30', qty, binId: BIN }],
    },
    idem(),
  );
  expect(rc.statusCode, rc.body).toBe(201);
  const b = await db().wmsBatch.findFirstOrThrow({ where: { variantId: A, batchNo } });
  const rel = await call(app, 'POST', '/wms/stock/quality/release', mgr, {
    warehouseId: W,
    batchId: b.id,
    qty,
  });
  expect(rel.statusCode, rel.body).toBe(200);
};
const dayRow = () =>
  db().wmsMovementDaily.findMany({
    where: { warehouseId: W, day: new Date(`${today()}T00:00:00Z`) },
  });
const sweep = () => app.diContainer.resolve('dashboardAlerts').sweep();
const myAlerts = async (status = 'OPEN,ACKNOWLEDGED') =>
  data<Alert[]>(
    await call(
      app,
      'GET',
      `/wms/alerts?warehouseId=${W}&status=${status}&from=${today()}&to=${today()}`,
      mgr,
    ),
  ).filter((a) => a.subject.id === A);

describe.skipIf(DB_URL === undefined)('D-74 dashboards + alerts against Postgres', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await db().wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    productFacts.set(A, {
      variantId: A,
      productId: randomUUID(),
      sku: `DB-${A.slice(0, 4)}`,
      barcode: null,
      productName: 'Layer mash',
      variantName: '50 kg',
      packSize: '50.000',
      packUnit: 'KG',
      isPrescriptionRequired: false,
      temperatureClass: 'AMB',
      shelfLifeMonths: 12,
      isActive: true,
      categoryId: randomUUID(),
      categoryPath: [randomUUID()],
      brandId: randomUUID(),
      brandName: 'Suguna',
      hsnCode: '2309',
      gstRate: '5.00',
      weightGrams: 100,
      minOrderQty: 1,
      maxOrderQty: null,
      version: 1,
    });
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', mgr, {
        code: randomCode('dsh'),
        name: 'IT Dashboard Hub',
        type: 'DEPOT',
        addressLine: 'Plot 4, Ring Road',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: '534006',
        temperatureClasses: ['AMB'],
      }),
    ).id;
    await db().wmsWarehouse.update({ where: { id: W }, data: { status: 'ACTIVE' } });
    const zone = data<{ id: string }>(
      await call(app, 'POST', `/admin/warehouses/${W}/zones`, mgr, {
        code: 'A',
        name: 'Ambient',
        temperatureClass: 'AMB',
      }),
    );
    const rack = data<{ id: string }>(
      await call(app, 'POST', `/admin/warehouses/${W}/zones/${zone.id}/racks`, mgr, {
        maxWeightKg: 9000,
        volumeM3: 30,
      }),
    );
    const made = await call(app, 'POST', `/admin/warehouses/${W}/racks/${rack.id}/bins`, mgr, {
      bins: [{ code: 'D1', maxWeightKg: 3000, volumeM3: 10, maxUnits: 1000 }],
    });
    expect(made.statusCode, made.body).toBe(201);
    BIN = data<{ id: string }[]>(made)[0]?.id ?? '';
    await receive('DSH-1', 100);
    await db().wmsVariantProjection.update({
      where: { variantId: A },
      data: { mrp: '50.00', sellingPrice: null },
    });
  });

  afterAll(async () => {
    await db().wmsAlert.deleteMany({ where: { warehouseId: W } });
    await db().wmsWarehouse.update({ where: { id: W }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('movement-daily: full SET recompute picks up a later receipt and never double counts', async () => {
    const rollups = app.diContainer.resolve('stockRollups');
    await rollups.rebuildMovements(W);
    expect((await dayRow()).reduce((a, r) => a + r.inbound, 0)).toBe(100);
    await receive('DSH-2', 10); // committed after the first run
    await rollups.rebuildMovements(W);
    await rollups.rebuildMovements(W);
    const rows = await dayRow();
    expect(rows.reduce((a, r) => a + r.inbound, 0)).toBe(110);
    expect(rows.reduce((a, r) => a + r.outbound, 0)).toBe(0);
  });

  it('kpis: physical = accounting for posted receipts, value at MRP; ETag → 304; Redis down → 200 without ETag', async () => {
    const url = `/wms/dashboard/kpis?warehouseId=${W}`;
    const first = await call(app, 'GET', url, viewer);
    expect(first.statusCode, first.body).toBe(200);
    const k = data<{
      physical: { value: number };
      accounting: { value: number };
      stockValue: { amount: string; basis: string };
    }>(first);
    expect(k.physical.value).toBe(110);
    expect(k.accounting.value).toBe(110);
    expect(k.stockValue).toMatchObject({ amount: '5500.00', basis: 'MRP' });
    const etag = first.headers.etag!;
    expect(etag).toMatch(/^"d/);
    const again = await call(app, 'GET', url, viewer, undefined, { 'if-none-match': etag });
    expect(again.statusCode).toBe(304);

    const redis = app.diContainer.resolve('redis');
    const fail = () => Promise.reject(new Error('redis down'));
    app.diContainer.register({
      redis: asValue({ get: fail, set: fail, incr: fail, del: fail, mget: fail } as never),
    });
    try {
      const down = await call(app, 'GET', url, viewer, undefined, { 'if-none-match': etag });
      expect(down.statusCode, down.body).toBe(200);
      expect(down.headers.etag).toBeUndefined();
      expect(data<{ physical: { value: number } }>(down).physical.value).toBe(110);
    } finally {
      app.diContainer.register({ redis: asValue(redis) });
    }
  });

  it('W4 reads: warehouse totals, product KPIs, ageing, lookups, level status, movement actors', async () => {
    const wh = await call(app, 'GET', '/wms/stock/overview/warehouses?fresh=1', mgr);
    expect(wh.statusCode, wh.body).toBe(200);
    const body = wh.json<{
      data: {
        warehouse: { id: string };
        physical: number;
        inToday: number;
        utilizationPct: number | null;
      }[];
      meta: { totals: { inflow: number } };
    }>();
    expect(body.data.find((r) => r.warehouse.id === W)).toMatchObject({
      physical: 110,
      inToday: 110,
      utilizationPct: 100,
    });
    expect(body.meta.totals.inflow).toBeGreaterThanOrEqual(110);
    const pk = data<{
      totalSkus: number;
      inStock: number;
      stockValue: { amount: string; basis: string };
    }>(await call(app, 'GET', `/wms/stock/products/kpis?warehouseId=${W}&fresh=1`, mgr));
    expect(pk).toMatchObject({
      totalSkus: 1,
      inStock: 1,
      stockValue: { amount: '5500.00', basis: 'MRP' },
    });
    const prods = data<
      { variantId: string; value: string; binCount: number; primaryBin: { id: string } | null }[]
    >(await call(app, 'GET', `/wms/stock/products?warehouseId=${W}`, mgr));
    expect(prods[0]).toMatchObject({ variantId: A, binCount: 1, primaryBin: { id: BIN } });
    expect(Number(prods[0]?.value)).toBe(5500);
    const age = data<{ totalUnits: number; buckets: { units: number }[] }>(
      await call(app, 'GET', `/wms/stock/ageing?warehouseId=${W}&buckets=30,90&fresh=1`, mgr),
    );
    expect(age.totalUnits).toBe(110);
    expect(age.buckets[0]?.units).toBe(110);
    const lk = data<{ adjustmentReasons: { code: string }[] }>(
      await call(app, 'GET', '/wms/stock/lookups', mgr),
    );
    expect(lk.adjustmentReasons.map((r) => r.code)).toContain('COUNT_DISCREPANCY');
    const recs = data<{ levelStatus: string | null }[]>(
      await call(app, 'GET', `/wms/stock/records?warehouseId=${W}`, mgr),
    );
    expect(recs[0]?.levelStatus).toBe('IN');
    const mv = data<{ actorName: string | null }[]>(
      await call(app, 'GET', `/wms/stock/movements?warehouseId=${W}`, mgr),
    );
    expect(mv.length).toBeGreaterThan(0);
    expect(mv[0]).toHaveProperty('actorName');
    const batch = await db().wmsBatch.findFirstOrThrow({
      where: { variantId: A, batchNo: 'DSH-1' },
    });
    const tr = data<{ chain: { step: string }[] }>(
      await call(app, 'GET', `/wms/stock/batches/${batch.id}/traceability?warehouseId=${W}`, mgr),
    );
    expect(tr.chain.map((c) => c.step)).toContain('CN');
  });

  it('alerts: one open alert per dedupe key under parallel sweeps; ack needs exception_raise; auto-resolve', async () => {
    await db().wmsStockThreshold.upsert({
      where: { warehouseId_variantId: { warehouseId: W, variantId: A } },
      create: { warehouseId: W, variantId: A, reorderLevel: 500, targetStock: 800 },
      update: { reorderLevel: 500, targetStock: 800 },
    });
    await Promise.all([sweep(), sweep(), sweep()]);
    const open = await myAlerts();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ type: 'LOW_STOCK', status: 'OPEN' });
    const id = open[0]?.id ?? '';

    const denied = await call(app, 'POST', `/wms/alerts/${id}/acknowledge`, viewer, {});
    expect(denied.statusCode).toBe(403);
    const ack = await call(app, 'POST', `/wms/alerts/${id}/acknowledge`, mgr, {});
    expect(ack.statusCode, ack.body).toBe(200);
    expect((await myAlerts())[0]).toMatchObject({ id, status: 'ACKNOWLEDGED' });
    const audit = await db().wmsAuditLog.findFirst({
      where: { targetId: id, action: 'alert.acknowledged' },
    });
    expect(audit).not.toBeNull();

    await db().wmsStockThreshold.update({
      where: { warehouseId_variantId: { warehouseId: W, variantId: A } },
      data: { reorderLevel: 0 },
    });
    await sweep();
    expect(await myAlerts()).toHaveLength(0);
    const resolved = await myAlerts('RESOLVED');
    expect(resolved.map((a) => a.id)).toContain(id);
  });

  it('D-74 search + scan: CN / bin resolve to their route; invoice query never waits on order-service; unknown → 404', async () => {
    const r = await db().wmsReceipt.findFirstOrThrow({
      where: { warehouseId: W },
      select: { id: true, cnNo: true },
    });
    const hits = data<{ type: string; id: string }[]>(
      await call(app, 'GET', `/wms/search?q=${r.cnNo}`, mgr),
    );
    expect(hits).toContainEqual(expect.objectContaining({ type: 'receipt', id: r.id }));
    const cn = await call(app, 'GET', `/wms/scan?code=${r.cnNo.toLowerCase()}`, mgr);
    expect(cn.statusCode, cn.body).toBe(200);
    expect(data(cn)).toEqual({
      kind: 'receipt',
      id: r.id,
      route: `/stock/receipts/${r.id}`,
      warehouseId: W,
    });
    const bin = data<{ kind: string; route: string }>(
      await call(app, 'GET', '/wms/scan?code=D1', mgr),
    );
    expect(bin.kind).toBe('bin');
    expect(bin.route.startsWith('/storage/bins/')).toBe(true);
    const started = Date.now();
    const inv = await call(app, 'GET', '/wms/search?q=FX/2627/0000001', mgr);
    expect(inv.statusCode, inv.body).toBe(200);
    expect(Date.now() - started).toBeLessThan(1000);
    expect((await call(app, 'GET', '/wms/scan?code=NOPE-XYZ-123', mgr)).statusCode).toBe(404);
    // order / shipment / vehicle SQL paths (fulfilment.view)
    const ops = staff(['warehouse.view', 'fulfilment.view']);
    for (const q of ['SHP-26', 'ord-26', 'AP39TX1234'])
      expect((await call(app, 'GET', `/wms/search?q=${q}`, ops)).statusCode).toBe(200);
  });
});
