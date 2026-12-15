import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, TEMPLATE, buildTestApp, call, data, errorOf, members, productFacts, randomCode, staff } from './harness.js';

/** D-74 Phase 4: cycle count — freeze race, blind lines, submit, recount, matrix-tiered adjustment. */
let app: FastifyInstance;
let W = '';
const A = randomUUID();
const PERMS = [
  'warehouse.view',
  'warehouse.create',
  'warehouse.configure',
  'inventory.view',
  'inventory.configure',
  'inventory.receive',
  'inventory.adjust',
  'quality.hold_release',
  'counts.manage',
  'counts.count',
];
const mgr = staff(PERMS);
const checker = staff(['warehouse.view', 'inventory.view', 'inventory.adjust']);
const superAdmin = staff(['warehouse.view', 'inventory.view', 'inventory.adjust', 'inventory.adjust_major']);
const c1 = staff(['inventory.view', 'counts.count']);
const c2 = staff(['inventory.view', 'counts.count']);
const idem = () => ({ 'idempotency-key': randomUUID() });
const db = () => app.diContainer.resolve('db');

interface Count {
  id: string;
  countNo: string;
  status: string;
  version: number;
  frozenBins: number;
  recounts: { id: string; recountNo: string; status: string }[];
}
interface Line {
  id: string;
  bin: { id: string };
  status: string;
  systemQty: number | null;
}
const pos = (binId: string) => db().wmsStockPosition.findFirstOrThrow({ where: { warehouseId: W, variantId: A, binId } });
const frozen = (binId: string) => db().wmsBinFreeze.findFirst({ where: { binId, releasedAt: null } });
const linesOf = async (id: string, as: string) => data<{ lines: Line[] }>(await call(app, 'GET', `/wms/counts/${id}/lines`, as)).lines;

describe.skipIf(DB_URL === undefined)('D-74 cycle count against Postgres', () => {
  const bin = { R1: '', R2: '', R3: '' };
  let count: Count;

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
      sku: `CC-${A.slice(0, 4)}`,
      barcode: null,
      productName: 'Grower feed',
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
      await call(app, 'POST', '/admin/warehouses', mgr, {
        code: randomCode('cnt'),
        name: 'IT Count Hub',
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
    members.set(
      W,
      new Map([
        [c1, { roleId: TEMPLATE.id, roleKey: 'picker' }],
        [c2, { roleId: TEMPLATE.id, roleKey: 'picker' }],
      ]),
    );
    const zone = data<{ id: string }>(await call(app, 'POST', `/admin/warehouses/${W}/zones`, mgr, { code: 'A', name: 'Ambient', temperatureClass: 'AMB' }));
    const rack = data<{ id: string }>(await call(app, 'POST', `/admin/warehouses/${W}/zones/${zone.id}/racks`, mgr, { maxWeightKg: 9000, volumeM3: 30 }));
    const made = await call(app, 'POST', `/admin/warehouses/${W}/racks/${rack.id}/bins`, mgr, {
      bins: ['R1', 'R2', 'R3'].map((code) => ({ code, maxWeightKg: 3000, volumeM3: 10, maxUnits: 1000 })),
    });
    expect(made.statusCode, made.body).toBe(201);
    for (const b of data<{ id: string; code: keyof typeof bin }[]>(made)) bin[b.code] = b.id;
    const rc = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      mgr,
      {
        warehouseId: W,
        lines: [
          { variantId: A, batchNo: 'CNT-1', expiryDate: '2027-06-30', qty: 100, binId: bin.R1 },
          { variantId: A, batchNo: 'CNT-2', expiryDate: '2027-07-31', qty: 50, binId: bin.R2 },
        ],
      },
      idem(),
    );
    expect(rc.statusCode, rc.body).toBe(201);
    for (const [batchNo, qty] of [
      ['CNT-1', 100],
      ['CNT-2', 50],
    ] as const) {
      const b = await db().wmsBatch.findFirstOrThrow({ where: { variantId: A, batchNo } });
      const rel = await call(app, 'POST', '/wms/stock/quality/release', mgr, { warehouseId: W, batchId: b.id, qty });
      expect(rel.statusCode, rel.body).toBe(200);
    }
  });

  afterAll(async () => {
    await db().wmsWarehouse.update({ where: { id: W }, data: { deletedAt: new Date() } });
    await app.close();
  });

  it('create is idempotent; the counter must be on the team', async () => {
    const key = idem();
    const body = { warehouseId: W, countType: 'BIN', scope: { binIds: [bin.R1, bin.R2] }, counterId: c1, blind: true };
    const first = await call(app, 'POST', '/wms/counts', mgr, body, key);
    expect(first.statusCode, first.body).toBe(201);
    count = data<Count>(first);
    expect(count).toMatchObject({ status: 'SCHEDULED' });
    expect(count.countNo).toMatch(/^CC-\d{4}-\d{4}$/);
    const again = await call(app, 'POST', '/wms/counts', mgr, body, key);
    expect(data<Count>(again).id).toBe(count.id);
    const outsider = await call(app, 'POST', '/wms/counts', mgr, { ...body, counterId: superAdmin }, idem());
    expect(errorOf(outsider).details).toMatchObject({ reason: 'NOT_A_MEMBER' });
    const kpis = data<{ scheduled: number }>(await call(app, 'GET', `/wms/counts/kpis?warehouseId=${W}`, mgr));
    expect(kpis.scheduled).toBeGreaterThanOrEqual(1);
  });

  it('freeze vs a move out of the bin: the move is in the snapshot or gets 423; later moves get 423', async () => {
    const preview = data<{ bins: number; blockers: string[] }>(await call(app, 'GET', `/wms/counts/freeze-preview?countId=${count.id}`, mgr));
    expect(preview).toMatchObject({ bins: 2, blockers: [] });
    const p1 = await pos(bin.R1);
    const [move, fr] = await Promise.all([
      call(app, 'POST', '/wms/stock/moves', mgr, { positionId: p1.id, toBinId: bin.R3, qty: 5 }),
      call(app, 'POST', `/wms/counts/${count.id}/freeze`, mgr, {}),
    ]);
    expect(fr.statusCode, fr.body).toBe(200);
    expect([200, 423]).toContain(move.statusCode);
    const r1 = (await linesOf(count.id, mgr)).find((l) => l.bin.id === bin.R1 && l.status === 'AVAILABLE');
    expect(r1?.systemQty).toBe(move.statusCode === 200 ? 95 : 100);
    expect((await pos(bin.R1)).available).toBe(r1?.systemQty);
    const later = await call(app, 'POST', '/wms/stock/moves', mgr, { positionId: p1.id, toBinId: bin.R3, qty: 1 });
    expect(later.statusCode).toBe(423);
    expect(errorOf(later).details).toMatchObject({ reason: 'BIN_FROZEN' });
    expect(await frozen(bin.R2)).not.toBeNull();
    // FEFO allocation never offers a frozen bin.
    const offered = await app.diContainer.resolve('runInTransaction')((tx) => app.diContainer.resolve('stockRepository').lockAvailable(tx, W, A));
    expect(offered.map((p) => p.binId)).not.toContain(bin.R1);
    expect(offered.map((p) => p.binId)).not.toContain(bin.R2);
  });

  it('blind: the counter never sees systemQty; submit → VARIANCE, clean bin unfrozen; replay is idempotent', async () => {
    const blind = await linesOf(count.id, c1);
    expect(blind.every((l) => l.systemQty === null)).toBe(true);
    const sys = await linesOf(count.id, mgr);
    const lines = sys.map((l) => ({ lineId: l.id, countedQty: (l.systemQty ?? 0) - (l.bin.id === bin.R1 ? 2 : 0) }));
    const other = await call(app, 'POST', `/wms/counts/${count.id}/submit`, c2, { lines }, idem());
    expect(other.statusCode).not.toBe(200);
    const key = idem();
    const res = await call(app, 'POST', `/wms/counts/${count.id}/submit`, c1, { lines }, key);
    expect(res.statusCode, res.body).toBe(200);
    expect(data<Count>(res).status).toBe('VARIANCE');
    expect(data<Count>(await call(app, 'POST', `/wms/counts/${count.id}/submit`, c1, { lines }, key)).status).toBe('VARIANCE');
    expect(await frozen(bin.R2)).toBeNull();
    expect(await frozen(bin.R1)).not.toBeNull();
    const v = data<{ totals: { varianceLines: number; units: number; net: number; tier: { tier: number } } }>(
      await call(app, 'GET', `/wms/counts/${count.id}/variance`, mgr),
    );
    expect(v.totals).toMatchObject({ varianceLines: 1, units: 2, net: -2, tier: { tier: 1 } });
  });

  it('recount: same counter → 409 SAME_COUNTER; another counter recounts', async () => {
    const same = await call(app, 'POST', `/wms/counts/${count.id}/recount`, mgr, { counterId: c1 });
    expect(errorOf(same).details).toMatchObject({ reason: 'SAME_COUNTER' });
    const rc = await call(app, 'POST', `/wms/counts/${count.id}/recount`, mgr, { counterId: c2, remarks: 'Check R1 again' });
    expect(rc.statusCode, rc.body).toBe(201);
    const d = data<Count>(rc);
    expect(d.status).toBe('RECOUNT');
    const rcv = d.recounts.find((r) => r.status === 'OPEN');
    expect(rcv?.recountNo).toMatch(/^RC-\d{4}-\d{4}$/);
    const sys = await linesOf(count.id, mgr);
    const sub = await call(app, 'POST', `/wms/counts/${count.id}/recounts/${rcv?.id ?? ''}/submit`, c2, {
      lines: sys.filter((l) => l.bin.id === bin.R1).map((l) => ({ lineId: l.id, countedQty: (l.systemQty ?? 0) - 2 })),
    });
    expect(sub.statusCode, sub.body).toBe(200);
    expect(data<Count>(sub).status).toBe('VARIANCE');
  });

  it('adjustment from the count: maker 403, checker applies the delta → COMPLETED, bins unfrozen', async () => {
    const before = (await pos(bin.R1)).available;
    const adj = await call(app, 'POST', '/wms/stock/adjustments', mgr, { warehouseId: W, reasonCode: 'COUNT_DISCREPANCY', cycleCountId: count.id }, idem());
    expect(adj.statusCode, adj.body).toBe(201);
    const a = data<{ id: string; status: string; version: number; approvalTier: number }>(adj);
    expect(a).toMatchObject({ status: 'PENDING_APPROVAL', approvalTier: 1 });
    expect(data<Count>(await call(app, 'GET', `/wms/counts/${count.id}`, mgr)).status).toBe('PENDING_APPROVAL');
    const cancel = await call(app, 'POST', `/wms/counts/${count.id}/cancel`, mgr, { reason: 'Changed our mind' });
    expect(errorOf(cancel).details).toMatchObject({ reason: 'ADJUSTMENT_PENDING' });
    expect((await call(app, 'POST', `/wms/stock/adjustments/${a.id}/approve`, mgr, { expectedVersion: a.version })).statusCode).toBe(403);
    const ok = await call(app, 'POST', `/admin/wms/stock/adjustments/${a.id}/approve`, checker, { expectedVersion: a.version, note: 'Count verified' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await pos(bin.R1)).available).toBe(before - 2);
    expect(data<Count>(await call(app, 'GET', `/wms/counts/${count.id}`, mgr)).status).toBe('COMPLETED');
    expect(await frozen(bin.R1)).toBeNull();
  });

  it('stock moved after unfreeze: approving a delta that would go negative → 409 COUNT_STALE; tier 2 needs adjust_major', async () => {
    const x = data<Count>(await call(app, 'POST', '/wms/counts', mgr, { warehouseId: W, countType: 'BIN', scope: { binIds: [bin.R2] }, counterId: c1, blind: false }, idem()));
    expect((await call(app, 'POST', `/wms/counts/${x.id}/freeze`, mgr, {})).statusCode).toBe(200);
    const lines = await linesOf(x.id, c1);
    const sub = await call(app, 'POST', `/wms/counts/${x.id}/submit`, c1, { lines: lines.map((l) => ({ lineId: l.id, countedQty: 10 })) }, idem());
    expect(data<Count>(sub).status).toBe('VARIANCE');
    expect((await call(app, 'POST', `/wms/counts/${x.id}/unfreeze`, mgr, { remarks: 'Urgent dispatch from R2' })).statusCode).toBe(200);
    const p2 = await pos(bin.R2);
    expect((await call(app, 'POST', '/wms/stock/moves', mgr, { positionId: p2.id, toBinId: bin.R3, qty: 45 })).statusCode).toBe(200);
    const a = data<{ id: string; version: number; approvalTier: number }>(
      await call(app, 'POST', '/wms/stock/adjustments', mgr, { warehouseId: W, reasonCode: 'PHYSICAL_VARIANCE', cycleCountId: x.id }, idem()),
    );
    expect(a.approvalTier).toBe(2);
    expect((await call(app, 'POST', `/admin/wms/stock/adjustments/${a.id}/approve`, checker, { expectedVersion: a.version })).statusCode).toBe(403);
    const stale = await call(app, 'POST', `/admin/wms/stock/adjustments/${a.id}/approve`, superAdmin, { expectedVersion: a.version });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale).details).toMatchObject({ reason: 'COUNT_STALE' });
  });

  it('D-78: count team, pause / resume, planner KPIs, page list and SKU history', async () => {
    interface Team extends Count {
      counters: { id: string }[];
      paused: boolean;
      itemsToCount: number | null;
    }
    const base = { warehouseId: W, countType: 'BIN', scope: { binIds: [bin.R3] }, blind: false, dueAt: new Date(Date.now() - 3_600_000).toISOString() };
    const bad = await call(app, 'POST', '/wms/counts', mgr, { ...base, counterIds: [c1, superAdmin] }, idem());
    expect(errorOf(bad).details).toMatchObject({ reason: 'NOT_A_MEMBER' });
    const made = await call(app, 'POST', '/wms/counts', mgr, { ...base, counterIds: [c1] }, idem());
    expect(made.statusCode, made.body).toBe(201);
    const x = data<Team>(made);
    expect(x.counters.map((c) => c.id)).toEqual([c1]);
    expect(x.itemsToCount).toBeNull();
    // c2 is not on the team yet: pause is refused (404); the manager adds c2.
    expect((await call(app, 'POST', `/wms/counts/${x.id}/freeze`, mgr, {})).statusCode).toBe(200);
    const np = await call(app, 'POST', `/wms/counts/${x.id}/pause`, c2, { reason: 'Shift break' });
    expect(np.statusCode, np.body).toBe(404); // not on the team, no counts.manage: hidden like any other warehouse
    const team = data<Team>(await call(app, 'POST', `/wms/counts/${x.id}/assign`, mgr, { counterIds: [c1, c2] }));
    expect(team.counters.map((c) => c.id)).toEqual([c1, c2]);
    expect(team.itemsToCount).toBeGreaterThanOrEqual(1);

    const lines = await linesOf(x.id, mgr);
    const save = (as: string) => call(app, 'PUT', `/wms/counts/${x.id}/progress`, as, { lines: lines.map((l) => ({ lineId: l.id, countedQty: l.systemQty ?? 0 })) });
    expect((await save(c2)).statusCode).toBe(200);
    // Two pauses at once: both succeed, one audit row.
    const [p1, p2] = await Promise.all([
      call(app, 'POST', `/wms/counts/${x.id}/pause`, c2, { reason: 'Shift break' }),
      call(app, 'POST', `/wms/counts/${x.id}/pause`, c1, { reason: 'Shift break' }),
    ]);
    expect([p1.statusCode, p2.statusCode]).toEqual([200, 200]);
    expect(await db().wmsAuditLog.count({ where: { targetId: x.id, action: 'count.paused' } })).toBe(1);
    expect(data<Team>(p1).paused).toBe(true);
    expect(errorOf(await save(c1)).details).toMatchObject({ reason: 'COUNT_PAUSED' });
    const sub = (key: Record<string, string>) =>
      call(app, 'POST', `/wms/counts/${x.id}/submit`, c2, { lines: lines.map((l) => ({ lineId: l.id, countedQty: (l.systemQty ?? 0) - 1 })) }, key);
    expect(errorOf(await sub(idem())).details).toMatchObject({ reason: 'COUNT_PAUSED' });

    const k = data<{ paused: number; overdue: number; totalUnits: number; delta: { basis: string } }>(await call(app, 'GET', `/wms/counts/kpis?warehouseId=${W}`, mgr));
    expect(k.paused).toBe(1);
    expect(k.overdue).toBeGreaterThanOrEqual(1);
    expect(k.totalUnits).toBeGreaterThan(0);
    expect(k.delta.basis).toBe('PREVIOUS_PERIOD');

    expect(data<Team>(await call(app, 'POST', `/wms/counts/${x.id}/resume`, c1)).paused).toBe(false);
    expect(data<Count>(await sub(idem())).status).toBe('VARIANCE');

    const page = await call(app, 'GET', `/wms/counts?warehouseId=${W}&page=1&limit=1&status=VARIANCE,PENDING_APPROVAL,SCHEDULED,FROZEN,IN_PROGRESS,RECOUNT`, mgr);
    expect(page.statusCode, page.body).toBe(200);
    const meta = (JSON.parse(page.body) as { meta: { total: number; page: number } }).meta;
    expect(meta.page).toBe(1);
    expect(meta.total).toBeGreaterThanOrEqual(1);
    expect(data<unknown[]>(await call(app, 'GET', `/wms/counts?warehouseId=${W}&zoneId=${randomUUID()}`, mgr))).toHaveLength(0);
    expect((await call(app, 'GET', `/wms/counts?warehouseId=${W}&page=1&cursor=abc`, mgr)).statusCode).toBe(422);

    const hist = data<{ countId: string; systemQty: number; countedQty: number; variance: number; countedBy: { id: string } }[]>(
      await call(app, 'GET', `/wms/stock/products/${A}/counts?warehouseId=${W}`, mgr),
    );
    const row = hist.find((h) => h.countId === x.id);
    expect(row).toBeDefined();
    expect(row?.variance).toBe((row?.countedQty ?? 0) - (row?.systemQty ?? 0));
    expect(row?.variance).toBeLessThan(0);
    expect(row?.countedBy.id).toBe(c2);
  });
});
