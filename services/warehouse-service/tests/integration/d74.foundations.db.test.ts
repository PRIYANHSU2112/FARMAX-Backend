import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { StockMove } from '../../src/features/stock/stock.engine.js';
import {
  DB_URL,
  buildTestApp,
  call,
  data,
  deliver,
  errorOf,
  productFacts,
  randomCode,
  staff,
} from './harness.js';

/** D-74 Phase 0 foundations: engine freeze / exact units, projection facts, approval matrix. */
let app: FastifyInstance;
let w: string;
let bins: string[] = [];
const ALL = [
  'warehouse.view',
  'warehouse.configure',
  'warehouse.create',
  'inventory.view',
  'inventory.configure',
  'inventory.receive',
  'inventory.adjust',
  'quality.hold_release',
];
const admin = staff(ALL);
const A = randomUUID();
const P = randomUUID();
const idem = () => ({ 'idempotency-key': randomUUID() });

const facts = (variantId: string, sku: string, version = 1) => ({
  variantId,
  productId: randomUUID(),
  sku,
  barcode: '8901234567890',
  productName: 'Layer Feed 50 kg',
  variantName: 'Layer Feed 50 kg',
  manufacturerName: 'NutriFarm Ltd',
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
  version,
});

const db = () => app.diContainer.resolve('db');
const engineMove = (moves: StockMove[], extra: { freezeBypassCountId?: string } = {}) =>
  app.diContainer.resolve('runInTransaction')((tx) =>
    app.diContainer.resolve('stockEngine').apply(tx, moves, {
      commandId: randomUUID(),
      kind: 'BIN_MOVE',
      refType: 'TEST',
      refId: null,
      refNo: 'IT-D74',
      reason: null,
      actorUserId: null,
      requestId: null,
      enforce: 'none',
      ...extra,
    }),
  );

const receive = async (variantId: string, batchNo: string, qty: number, binId: string) => {
  const res = await call(
    app,
    'POST',
    '/admin/wms/stock/receipts',
    admin,
    { warehouseId: w, lines: [{ variantId, batchNo, expiryDate: '2027-06-30', qty, binId }] },
    idem(),
  );
  expect(res.statusCode, res.body).toBe(201);
  const b = await db().wmsBatch.findFirstOrThrow({ where: { variantId, batchNo } });
  const pos = await db().wmsStockPosition.findFirstOrThrow({
    where: { warehouseId: w, batchId: b.id, binId },
  });
  return { batchId: b.id, positionId: pos.id };
};

const binMove = (positionId: string, batchId: string, toBin: string, qty: number) =>
  ({
    type: 'BIN_MOVE',
    from: 'QC_HOLD',
    to: 'QC_HOLD',
    qty,
    source: { id: positionId },
    target: {
      warehouseId: w,
      variantId: A,
      batchId,
      binId: toBin,
      ownerType: 'FARMX',
      vendorId: null,
    },
  }) satisfies StockMove;

describe.skipIf(DB_URL === undefined)('D-74 Phase 0 foundations against Postgres', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await db().wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    await db().wmsApprovalRule.deleteMany({});
    productFacts.set(A, facts(A, `D74-${A.slice(0, 4)}`));
    productFacts.set(P, facts(P, `D74P-${P.slice(0, 4)}`));
    w = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', admin, {
        code: randomCode('d74'),
        name: 'IT D-74 Depot',
        type: 'DEPOT',
        addressLine: 'Plot 74, Industrial Estate',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: '534001',
        temperatureClasses: ['AMB'],
      }),
    ).id;
    const zone = data<{ id: string }>(
      await call(app, 'POST', `/admin/warehouses/${w}/zones`, admin, {
        code: 'A',
        name: 'Feed',
        temperatureClass: 'AMB',
      }),
    );
    const rack = await call(app, 'POST', `/admin/warehouses/${w}/zones/${zone.id}/racks`, admin, {
      maxWeightKg: 9000,
      volumeM3: 30,
      generateBins: { count: 3, maxWeightKg: 3000, volumeM3: 10 },
    });
    expect(rack.statusCode, rack.body).toBe(201);
    bins = data<{ id: string }[]>(
      await call(app, 'GET', `/admin/warehouses/${w}/bins?limit=10`, admin),
    ).map((b) => b.id);
  });

  afterAll(async () => {
    await db().wmsBinFreeze.updateMany({
      where: { warehouseId: w, releasedAt: null },
      data: { releasedAt: new Date() },
    });
    await db().wmsApprovalRule.deleteMany({});
    await db().wmsWarehouse.update({ where: { id: w }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('engine: a frozen bin refuses moves (423 BIN_FROZEN); the count’s own adjustment passes', async () => {
    const { batchId, positionId } = await receive(A, 'D74-FRZ', 10, bins[0]!);
    const countTaskId = randomUUID();
    await db().wmsBinFreeze.create({
      data: { warehouseId: w, binId: bins[1]!, countTaskId, frozenBy: randomUUID() },
    });
    // Into the frozen bin.
    await expect(
      engineMove([binMove(positionId, batchId, bins[1]!, 2)]),
    ).rejects.toMatchObject({
      statusCode: 423,
      details: { reason: 'BIN_FROZEN' },
    });
    // The count's own adjustment goes through.
    await engineMove([binMove(positionId, batchId, bins[1]!, 2)], {
      freezeBypassCountId: countTaskId,
    });
    const moved = await db().wmsStockPosition.findFirstOrThrow({
      where: { batchId, binId: bins[1]! },
    });
    expect(moved.qcHold).toBe(2);
    // Out of the frozen bin is refused too.
    await expect(
      engineMove([binMove(moved.id, batchId, bins[2]!, 1)]),
    ).rejects.toMatchObject({
      statusCode: 423,
    });
    await db().wmsBinFreeze.updateMany({
      where: { binId: bins[1]! },
      data: { releasedAt: new Date() },
    });
    await engineMove([binMove(moved.id, batchId, bins[2]!, 1)]);
  });

  it('race: a move that starts while a freeze is being taken is refused once the freeze commits', async () => {
    const { batchId, positionId } = await receive(A, 'D74-RACE', 6, bins[0]!);
    const countTaskId = randomUUID();
    // The freeze: bins then positions FOR UPDATE (id order), insert, hold, commit.
    const freeze = db().$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "warehouse_bins" WHERE "id" = ${bins[0]}::uuid FOR UPDATE`;
        await tx.$queryRaw`SELECT "id" FROM "warehouse_stock_positions" WHERE "binId" = ${bins[0]}::uuid ORDER BY "id" FOR UPDATE`;
        await tx.wmsBinFreeze.create({
          data: { warehouseId: w, binId: bins[0]!, countTaskId, frozenBy: randomUUID() },
        });
        await tx.$executeRaw`SELECT pg_sleep(0.4)`;
      },
      { timeout: 10_000 },
    );
    await new Promise((r) => setTimeout(r, 100));
    const move = engineMove([binMove(positionId, batchId, bins[2]!, 1)]);
    await freeze;
    await expect(move).rejects.toMatchObject({ statusCode: 423 });
    const pos = await db().wmsStockPosition.findUniqueOrThrow({ where: { id: positionId } });
    expect(pos.qcHold).toBe(6);
    await db().wmsBinFreeze.updateMany({
      where: { binId: bins[0]! },
      data: { releasedAt: new Date() },
    });
  });

  it('engine: unitCodes move exactly the scanned units; wrong codes → 409 UNIT_MISMATCH', async () => {
    const { batchId, positionId } = await receive(A, 'D74-QR', 5, bins[0]!);
    const gen = await call(app, 'POST', `/wms/stock/batches/${batchId}/units/generate`, admin, {
      warehouseId: w,
    });
    expect(gen.statusCode, gen.body).toBe(201);
    const units = await db().wmsStockUnit.findMany({
      where: { batchId },
      orderBy: { seq: 'desc' },
      take: 2,
    });
    const codes = units.map((u) => u.qrCode);
    await engineMove([{ ...binMove(positionId, batchId, bins[2]!, 2), unitCodes: codes }]);
    const after = await db().wmsStockUnit.findMany({ where: { qrCode: { in: codes } } });
    expect(after.every((u) => u.binId === bins[2])).toBe(true);
    // Lowest-seq units stayed (exact move, not FIFO by seq).
    expect(await db().wmsStockUnit.count({ where: { batchId, binId: bins[0]! } })).toBe(3);
    const err = await engineMove([
      {
        ...binMove(positionId, batchId, bins[2]!, 2),
        unitCodes: [codes[0]!, 'FX-NOPE-0001'],
      },
    ]).catch((e: unknown) => e);
    expect(err).toMatchObject({ statusCode: 409, details: { reason: 'UNIT_MISMATCH' } });
    // Non-serialized batch with codes → NOT_SERIALIZED.
    const plain = await receive(A, 'D74-PLAIN', 3, bins[0]!);
    const err2 = await engineMove([
      {
        ...binMove(plain.positionId, plain.batchId, bins[2]!, 1),
        unitCodes: ['FX-ANY-0001'],
      },
    ]).catch((e: unknown) => e);
    expect(err2).toMatchObject({ details: { reason: 'NOT_SERIALIZED' } });
  });

  it('projection: MRP / dimensions from variant facts; selling price newest sequence wins', async () => {
    await receive(P, 'D74-P1', 1, bins[0]!);
    await deliver(app, 'product.variant_updated.v1', {
      ...facts(P, `D74P-${P.slice(0, 4)}`, 2),
      mrp: '1250.00',
      lengthMm: 600,
      widthMm: 400,
      heightMm: 150,
    });
    await deliver(app, 'pricing.price_changed.v1', {
      variantId: P,
      sellingPrice: '1150.00',
      currency: 'INR',
      effectiveFrom: new Date().toISOString(),
      sequence: 5,
    });
    await deliver(app, 'pricing.price_changed.v1', {
      variantId: P,
      sellingPrice: '999.00',
      currency: 'INR',
      effectiveFrom: new Date().toISOString(),
      sequence: 4,
    });
    const v = await db().wmsVariantProjection.findUniqueOrThrow({ where: { variantId: P } });
    expect(v.mrp?.toString()).toBe('1250');
    expect(v.sellingPrice?.toString()).toBe('1150');
    expect(v).toMatchObject({
      lengthMm: 600,
      widthMm: 400,
      heightMm: 150,
      hsnCode: '2309',
      barcode: '8901234567890',
    });
  });

  it('quality state: newest version wins (late v2 after v3 is ignored)', async () => {
    const { batchId } = await receive(A, 'D74-QS', 1, bins[0]!);
    const ev = (state: string, version: number) => ({
      batchId,
      state,
      qualityBlocked: state !== 'RELEASED',
      certificateStatus: 'VALID',
      coaRef: 'COA-1',
      version,
    });
    await deliver(app, 'quality.batch_state_changed.v1', ev('RELEASED', 3));
    await deliver(app, 'quality.batch_state_changed.v1', ev('QUARANTINED', 2));
    const b = await db().wmsBatch.findUniqueOrThrow({ where: { id: batchId } });
    expect(b).toMatchObject({ qualityState: 'RELEASED', qualityStateVersion: 3 });
  });

  it('approval matrix: defaults, replace, stale version 409, invalid tiers 422, panel-only grant 403', async () => {
    const list = await call(
      app,
      'GET',
      '/admin/wms/approval-rules?subject=STOCK_ADJUSTMENT',
      admin,
    );
    expect(list.statusCode, list.body).toBe(200);
    expect(
      data<{ version: number; isDefault: boolean; tiers: unknown[] }[]>(list)[0],
    ).toMatchObject({
      version: 0,
      isDefault: true,
    });
    const body = (expectedVersion: number, minUnits = 40) => ({
      expectedVersion,
      tiers: [
        { tier: 1, permission: 'inventory.adjust', label: 'Inventory admin' },
        { tier: 2, minUnits, permission: 'inventory.adjust_major', label: 'Super Admin' },
      ],
    });
    const put = await call(
      app,
      'PUT',
      '/admin/wms/approval-rules/STOCK_ADJUSTMENT',
      admin,
      body(0),
    );
    expect(put.statusCode, put.body).toBe(200);
    expect(data<{ version: number; isDefault: boolean }>(put)).toMatchObject({
      version: 1,
      isDefault: false,
    });
    const stale = await call(
      app,
      'PUT',
      '/admin/wms/approval-rules/STOCK_ADJUSTMENT',
      admin,
      body(0),
    );
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale).details?.reason).toBe('VERSION_CONFLICT');
    const gap = await call(app, 'PUT', '/admin/wms/approval-rules/STOCK_ADJUSTMENT', admin, {
      expectedVersion: 1,
      tiers: [
        { tier: 1, permission: 'inventory.adjust', label: 'x1' },
        { tier: 3, minUnits: 5, permission: 'inventory.adjust_major', label: 'x3' },
      ],
    });
    expect(gap.statusCode).toBe(422);
    const scoped = staff([], { [w]: ['inventory.configure'] });
    expect((await call(app, 'GET', '/admin/wms/approval-rules', scoped)).statusCode).toBe(403);
    const d = await app.diContainer
      .resolve('approvalsService')
      .evaluate('STOCK_ADJUSTMENT', { units: 45, pct: null, value: null });
    expect(d).toEqual({ tier: 2, permission: 'inventory.adjust_major', label: 'Super Admin' });
  });

  it('race: two saves of the same version → one wins, the other 409', async () => {
    const cur = data<{ version: number }[]>(
      await call(app, 'GET', '/admin/wms/approval-rules?subject=DEBIT_NOTE', admin),
    )[0]?.version ?? 0;
    const save = (label: string) =>
      call(app, 'PUT', '/admin/wms/approval-rules/DEBIT_NOTE', admin, {
        expectedVersion: cur,
        tiers: [{ tier: 1, permission: 'receiving.debit_note_approve', label }],
      });
    const res = await Promise.all([save('Finance A'), save('Finance B')]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  });
});
