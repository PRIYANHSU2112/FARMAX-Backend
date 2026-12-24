import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, errorOf, feedRows, inventoryCutover, productFacts, randomCode, staff } from './harness.js';

/** D-77 W21.09 valuation: run → review → lock (SoD, lock race), locked month refuses a re-run, one unit cost. */
let app: FastifyInstance;
const admin = staff(['warehouse.view', 'warehouse.create', 'warehouse.configure', 'inventory.view', 'inventory.receive', 'quality.view', 'quality.hold_release']);
const fin1 = staff(['inventory.view', 'settlements.approve']);
const fin2 = staff(['inventory.view', 'settlements.approve']);
const B = randomUUID();
const PERIOD = '2026-01';
let W = '';

const db = () => app.diContainer.resolve('db');
interface Summary {
  status: string;
  version: number;
  unitsWithoutCost: number;
  byWarehouse: { warehouseId: string; units: number }[];
}

describe.skipIf(DB_URL === undefined)('D-77 W21.09 valuation (Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await db().wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    inventoryCutover.mode = 'WMS';
    productFacts.set(B, {
      variantId: B,
      productId: randomUUID(),
      sku: `VL-${B.slice(0, 4)}`,
      barcode: null,
      productName: 'Starter Crumbs 25 kg',
      variantName: 'Starter Crumbs 25 kg',
      manufacturerName: null,
      packSize: '25.000',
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
      weightGrams: 25_000,
      minOrderQty: 1,
      maxOrderQty: null,
      version: 1,
    });
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', admin, {
        code: randomCode('vl'),
        name: 'IT Valuation Depot',
        type: 'DEPOT',
        addressLine: 'Road 9',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: '534012',
        temperatureClasses: ['AMB'],
      }),
    ).id;
    const zone = data<{ id: string }>(
      await call(app, 'POST', `/admin/warehouses/${W}/zones`, admin, { code: 'A', name: 'Feed', temperatureClass: 'AMB' }),
    );
    await call(app, 'POST', `/admin/warehouses/${W}/zones/${zone.id}/racks`, admin, {
      maxWeightKg: 9000,
      volumeM3: 30,
      generateBins: { count: 1, maxWeightKg: 3000, volumeM3: 10 },
    });
    const [bin] = data<{ id: string }[]>(await call(app, 'GET', `/admin/warehouses/${W}/bins?limit=10`, admin));
    const r = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      admin,
      { warehouseId: W, lines: [{ variantId: B, batchNo: `V1-${B.slice(0, 4)}`, expiryDate: '2027-09-01', qty: 10, binId: bin?.id }] },
      { 'idempotency-key': randomUUID() },
    );
    expect(r.statusCode, r.body).toBe(201);
    // The test month is shared across runs of this suite: start it clean.
    await db().wmsValuationSnapshot.deleteMany({ where: { period: PERIOD } });
    await db().wmsValuationPeriod.deleteMany({ where: { period: PERIOD } });
  });

  afterAll(async () => {
    await db().wmsWarehouse.update({ where: { id: W }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('run → review → lock: finance only, reviewer ≠ locker, lock ×5 → one, locked month refuses a re-run', async () => {
    expect((await call(app, 'POST', '/admin/wms/valuation/runs', admin, { period: PERIOD })).statusCode).toBe(403);
    expect((await call(app, 'POST', '/admin/wms/valuation/runs', fin1, { period: '2099-01' })).statusCode).toBe(422);
    expect((await call(app, 'POST', '/wms/valuation/runs', fin1, { period: PERIOD })).statusCode).toBe(404);
    const ran = await call(app, 'POST', '/admin/wms/valuation/runs', fin1, { period: PERIOD });
    expect(ran.statusCode, ran.body).toBe(200);
    let s = data<Summary>(ran);
    expect(s.status).toBe('DRAFT');
    expect(s.byWarehouse.find((x) => x.warehouseId === W)?.units).toBe(10);
    const snap = await db().wmsValuationSnapshot.findUnique({
      where: { period_warehouseId_variantId: { period: PERIOD, warehouseId: W, variantId: B } },
    });
    // No PO and no costed receipt: the units stay un-costed (NOT_AVAILABLE on screen).
    expect(snap).toMatchObject({ qty: 10, costBasis: 'NONE', basisMissingQty: 10, wacUnitPaise: null });

    s = data<Summary>(await call(app, 'POST', `/admin/wms/valuation/periods/${PERIOD}/review`, fin1, { expectedVersion: s.version }));
    expect(s.status).toBe('REVIEWED');
    const self = await call(app, 'POST', `/admin/wms/valuation/periods/${PERIOD}/lock`, fin1, { expectedVersion: s.version });
    expect(self.statusCode).toBe(403);
    const inBooks = async () => (await feedRows<{ period: string; warehouses: { warehouseId: string }[] }>(app, 'valuations')).filter((m) => m.period === PERIOD);
    expect(await inBooks()).toEqual([]);
    const locks = await Promise.all(
      Array.from({ length: 5 }, () => call(app, 'POST', `/admin/wms/valuation/periods/${PERIOD}/lock`, fin2, { expectedVersion: s.version })),
    );
    expect(locks.filter((x) => x.statusCode === 200)).toHaveLength(1);
    for (const x of locks.filter((y) => y.statusCode !== 200)) expect(x.statusCode).toBe(409);
    const again = await call(app, 'POST', '/admin/wms/valuation/runs', fin1, { period: PERIOD });
    expect(errorOf(again).details?.reason).toBe('PERIOD_LOCKED');
    // D-84: the locked month goes to the books, per warehouse and by its own method.
    const at = async () => (await inBooks()).map((m) => m.warehouses.find((x) => x.warehouseId === W));
    expect(await at()).toEqual([{ warehouseId: W, units: 10, unitsWithoutCost: 10, valuePaise: 0 }]);
    await db().wmsValuationSnapshot.update({
      where: { period_warehouseId_variantId: { period: PERIOD, warehouseId: W, variantId: B } },
      data: { wacValuePaise: 90_000n, fifoValuePaise: 95_000n, basisMissingQty: 0 },
    });
    expect(await at()).toEqual([{ warehouseId: W, units: 10, unitsWithoutCost: 0, valuePaise: 90_000 }]);
    await db().wmsValuationPeriod.update({ where: { period: PERIOD }, data: { method: 'FIFO' } });
    expect(await at()).toMatchObject([{ valuePaise: 95_000 }]);
    const listed = data<{ variantId: string; costBasis: string }[]>(
      await call(app, 'GET', `/wms/valuation/snapshots?period=${PERIOD}&warehouseId=${W}`, admin),
    );
    expect(listed.map((x) => x.variantId)).toEqual([B]);
  });

  it('one unit cost: latest WAC snapshot, used by write-offs / RTV / transfer docs / K5', async () => {
    const svc = app.diContainer.resolve('valuationService');
    expect((await svc.unitCosts([W], [B])).get(`${W}:${B}`)).toBeUndefined();
    await db().wmsValuationSnapshot.update({
      where: { period_warehouseId_variantId: { period: PERIOD, warehouseId: W, variantId: B } },
      data: { wacUnitPaise: 12_345n, costBasis: 'WAC', basisMissingQty: 0 },
    });
    expect((await svc.unitCosts([W], [B])).get(`${W}:${B}`)).toEqual({ rupees: '123.45', basis: 'WAC' });
    expect((await svc.unitCostMap([W], [B])).get(`${W}:${B}`)).toBe('123.45');
    expect((await call(app, 'GET', `/wms/receiving/${randomUUID()}/charges`, admin)).statusCode).toBe(404);
  });
});
