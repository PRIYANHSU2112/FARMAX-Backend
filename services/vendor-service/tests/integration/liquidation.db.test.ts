import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { UpstreamRefusal } from '../../src/adapters/internal-http.js';
import type { Caller, VendorCaller } from '../../src/middleware/guards.js';
import { DB_URL, buildTestApp } from './harness.js';

/**
 * D-79 P8 liquidation against REAL Postgres (warehouse + order-service faked): every proposal is
 * manual, Tier 3 / deep needs the category manager, approval switches the promotion on first,
 * day-180 approve ≠ execute. Same DB rule as harness.ts.
 */
const day = (n: number) => new Date(Date.now() + 19_800_000 + n * 86_400_000).toISOString().slice(0, 10);

const PROMOTION = randomUUID();

class FakeUpstreams {
  readonly calls: { method: string; path: string; body?: object }[] = [];
  readonly batches = new Map<string, object[]>();
  readonly lots = new Map<string, object[]>();
  refuseNext: UpstreamRefusal | null = null;

  call<T>(_service: string, method: string, path: string, body?: object): Promise<T> {
    this.calls.push({ method, path, body });
    const vendorId = /vendor-stock\/([^/]+)\//.exec(path)?.[1] ?? '';
    if (path.includes('/batches')) return Promise.resolve((this.batches.get(vendorId) ?? []) as T);
    if (path.includes('/sor-lots')) return Promise.resolve({ storageRatePaise: 50, graceDays: 15, lots: this.lots.get(vendorId) ?? [] } as T);
    if (this.refuseNext !== null && method === 'PUT') {
      const r = this.refuseNext;
      this.refuseNext = null;
      return Promise.reject(r);
    }
    if (method === 'PUT') return Promise.resolve({ id: PROMOTION } as T);
    if (path.endsWith('/usage')) return Promise.resolve([] as T);
    return Promise.resolve({} as T);
  }
}

const vendorCaller = (vendorId: string): VendorCaller => ({ userId: randomUUID(), vendorId, ip: '127.0.0.1', requestId: 'it', has: () => true });
const staffCaller = (...perms: string[]): Caller => ({ userId: randomUUID(), ip: '127.0.0.1', requestId: 'it', has: (k: string) => Promise.resolve(perms.includes(k)) });
const batch = (o: { daysToExpiry: number; categoryId?: string; available?: number; expired?: number }) => {
  const batchId = randomUUID();
  const warehouseId = randomUUID();
  return {
    batchId,
    warehouseId,
    node: 'Tanuku',
    variantId: randomUUID(),
    categoryId: o.categoryId ?? randomUUID(),
    sku: `SKU-${batchId.slice(0, 4)}`,
    item: 'ND vaccine 1000 doses',
    pack: '1000 doses',
    batch: 'B-1',
    units: o.available ?? 40,
    available: o.available ?? 40,
    held: 0,
    expired: o.expired ?? 0,
    expiresOn: day(o.daysToExpiry),
    receivedAt: day(-100),
    daysToExpiry: o.daysToExpiry,
    tier: null,
    weeklyOfftake: 2,
    writeOffUnits: 10,
    price: '100.00',
    key: `${batchId}:${warehouseId}`,
  };
};

describe.skipIf(DB_URL === undefined)('liquidation (D-79 P8)', () => {
  let app: FastifyInstance;
  const up = new FakeUpstreams();
  const liq = () => app.diContainer.resolve('liquidationService');
  const d180 = () => app.diContainer.resolve('day180Service');

  beforeAll(async () => {
    app = await buildTestApp({ upstreams: up });
  });
  afterAll(async () => {
    await app.close();
  });

  it('ladder: a Tier 3 change waits for the category manager; a newer proposal replaces the pending one', async () => {
    const vendorId = randomUUID();
    const categoryId = randomUUID();
    up.batches.set(vendorId, [batch({ daysToExpiry: 50, categoryId })]);
    const vc = vendorCaller(vendorId);
    const tiers = (t3: number) => [
      { tier: 1 as const, daysToExpiry: 90, discountPct: 10 },
      { tier: 2 as const, daysToExpiry: 60, discountPct: 20 },
      { tier: 3 as const, daysToExpiry: 30, discountPct: t3 },
    ];
    const first = await liq().proposeLadder(vc, { categories: [{ category: categoryId, tiers: tiers(40) }] });
    expect(first.changes).toMatchObject([{ deep: true }]);
    const second = await liq().proposeLadder(vc, { categories: [{ category: categoryId, tiers: tiers(45) }] });
    const changes = await liq().changes({ vendorId, limit: 10 });
    expect(changes.items.map((c) => c.status).sort()).toEqual(['PENDING', 'WITHDRAWN']);
    const pending = changes.items.find((c) => c.status === 'PENDING');
    expect(pending?.changeNo).toBe(second.changes[0]?.changeNo);
    if (pending === undefined) return;
    await expect(liq().decideChange(staffCaller('liquidation.approve'), pending.changeId, true, { expectedVersion: pending.version })).rejects.toMatchObject({ statusCode: 403 });
    const ok = await liq().decideChange(staffCaller('liquidation.approve', 'liquidation.approve_deep'), pending.changeId, true, { expectedVersion: pending.version });
    expect(ok.status).toBe('APPROVED');
    const ladder = await liq().ladder(vendorId);
    expect(ladder[0]?.tiers.find((t) => t.tier === 3)?.discountPct).toBe(45);
    expect(await liq().ladderNames(vendorId)).toEqual(['STANDARD', ok.changeNo]);
  });

  it('flash sale: proposal → approve switches the promotion on → pause / resume follow it', async () => {
    const vendorId = randomUUID();
    const b = batch({ daysToExpiry: 45 });
    up.batches.set(vendorId, [b]);
    const vc = vendorCaller(vendorId);
    const made = await liq().flashSale(vc, { batchId: b.key, discountPct: 20, from: day(0), to: day(10) });
    expect(made).toMatchObject({ state: 'PENDING_APPROVAL', approver: 'FarmX liquidation desk' });
    const before = await liq().programme(vendorId, made.programmeId);
    const approved = await liq().approve(staffCaller('liquidation.approve'), made.programmeId, { expectedVersion: before.version });
    expect(approved.state).toBe('LIVE');
    expect(approved.promotionId).toBe(PROMOTION);
    const put = up.calls.find((c) => c.method === 'PUT' && c.path.endsWith(`liq:${made.programmeId}`));
    expect(put?.body).toMatchObject({ activate: true, promotion: { benefitType: 'PERCENTAGE', percentage: 20, maxDiscountAmount: 800 } });
    expect((await liq().pauseResume(vc, made.programmeId, 'PAUSED')).state).toBe('PAUSED');
    expect((await liq().pauseResume(vc, made.programmeId, 'APPROVED')).state).toBe('LIVE');
    await expect(liq().programme(randomUUID(), made.programmeId)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('refused by pricing: nothing stays live and the programme stays pending; deep needs the category manager', async () => {
    const vendorId = randomUUID();
    const b = batch({ daysToExpiry: 20 });
    up.batches.set(vendorId, [b]);
    const made = await liq().flashSale(vendorCaller(vendorId), { batchId: b.key, discountPct: 40, from: day(0), to: day(10) });
    expect(made.approver).toBe('Category Manager');
    const p = await liq().programme(vendorId, made.programmeId);
    await expect(liq().approve(staffCaller('liquidation.approve'), made.programmeId, { expectedVersion: p.version })).rejects.toMatchObject({ statusCode: 403 });
    up.refuseNext = new UpstreamRefusal(409, 'CONFLICT', 'Overlaps another offer', { reason: 'PROMO_OVERLAP' });
    await expect(liq().approve(staffCaller('liquidation.approve', 'liquidation.approve_deep'), made.programmeId, { expectedVersion: p.version })).rejects.toMatchObject({ statusCode: 409 });
    expect((await liq().programme(vendorId, made.programmeId)).state).toBe('PENDING_APPROVAL');
  });

  it('locked stock cannot go on sale', async () => {
    const vendorId = randomUUID();
    const b = batch({ daysToExpiry: -2, expired: 40, available: 0 });
    up.batches.set(vendorId, [b]);
    await expect(liq().flashSale(vendorCaller(vendorId), { batchId: b.key, discountPct: 20, from: day(0), to: day(5) })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('day-180: vendor decides, staff approve, another staff member records the execution', async () => {
    const vendorId = randomUUID();
    const lotKey = `${randomUUID()}:${randomUUID()}`;
    const [batchId, warehouseId] = lotKey.split(':');
    up.lots.set(vendorId, [{ lotKey, batchId, warehouseId, node: 'Tanuku', variantId: randomUUID(), sku: 'SKU-1', item: 'ND vaccine', batch: 'B-1', units: 12, value: '1200.00', receivedAt: day(-175), dueOn: day(5), rtvId: null }]);
    const vc = vendorCaller(vendorId);
    const list = await d180().list(vendorId, { limit: 10 });
    expect(list.items[0]).toMatchObject({ lotId: lotKey, decision: null });
    const [a, b] = await Promise.all([d180().decide(vc, lotKey, { choice: 'RETURN' }), d180().decide(vc, lotKey, { choice: 'DESTROY' })]);
    expect([a.decision, b.decision]).toContain('DESTROY');
    const queued = (await d180().queue({ vendorId, limit: 10 })).items;
    expect(queued).toHaveLength(1);
    const q = queued[0];
    if (q === undefined) return;
    const approver = staffCaller('liquidation.approve');
    const approved = await d180().decideStaff(approver, q.decisionId, true, { expectedVersion: q.version });
    await expect(d180().execute(approver, q.decisionId, { documentNo: 'RTV-2612-0001', expectedVersion: approved.version })).rejects.toMatchObject({ statusCode: 403 });
    const done = await d180().execute(staffCaller('liquidation.approve'), q.decisionId, { documentNo: 'RTV-2612-0001', expectedVersion: approved.version });
    expect(done).toMatchObject({ status: 'EXECUTED', documentNo: 'RTV-2612-0001' });
    await expect(d180().decide(vc, lotKey, { choice: 'DESTROY' })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('day-180: no extension beyond six months; an old extension can only be replaced', async () => {
    const vendorId = randomUUID();
    const lotKey = `${randomUUID()}:${randomUUID()}`;
    const [batchId = '', warehouseId = ''] = lotKey.split(':');
    const variantId = randomUUID();
    up.lots.set(vendorId, [{ lotKey, batchId, warehouseId, node: 'Tanuku', variantId, sku: 'SKU-1', item: 'ND vaccine', batch: 'B-1', units: 12, value: '1200.00', receivedAt: day(-175), challanDate: day(-176), returnBy: day(-6), dueOn: day(4), rtvId: null }]);
    expect((await d180().detail(vendorId, lotKey)).options.map((o) => o.choice)).toEqual(['RETURN', 'DESTROY']);
    const old = await app.diContainer.cradle.db.vndDay180Decision.create({ data: { vendorId, lotKey, batchId, warehouseId, variantId, units: 12, choice: 'EXTEND', extendDays: 30, status: 'SUBMITTED', requestedBy: randomUUID() } });
    await expect(d180().decideStaff(staffCaller('liquidation.approve'), old.id, true, { expectedVersion: old.version })).rejects.toMatchObject({ statusCode: 409, details: { reason: 'NO_EXTENSION' } });
    await app.diContainer.cradle.db.vndDay180Decision.update({ where: { id: old.id }, data: { status: 'APPROVED' } });
    expect(await d180().decide(vendorCaller(vendorId), lotKey, { choice: 'RETURN' })).toMatchObject({ decision: 'RETURN', decisionStatus: 'SUBMITTED', challanDate: day(-176) });
  });
});
