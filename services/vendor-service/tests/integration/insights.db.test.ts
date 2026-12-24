import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { VendorCaller } from '../../src/middleware/guards.js';
import { DB_URL, buildTestApp } from './harness.js';

/**
 * D-79 P10 insights against REAL Postgres (order / product / warehouse / auth faked): sales rollups
 * from payables (+ order geo), forecast, territory suppression, replenishment run + decisions,
 * report export → private file → download, permission and vendor isolation, schedules. Same DB
 * rule as harness.ts.
 */
const WEEK = 7 * 86_400_000;
const NODE = randomUUID();

class FakeUpstreams {
  readonly geo = new Map<string, { farmId: string; district: string }>();
  readonly items = new Map<string, object[]>();
  readonly stock = new Map<string, object[]>();
  readonly members = new Map<string, object[]>();

  call<T>(_service: string, _method: string, path: string, body?: { ids?: string[] }): Promise<T> {
    if (path === '/internal/orders/geo') return Promise.resolve((body?.ids ?? []).flatMap((id) => { const g = this.geo.get(id); return g === undefined ? [] : [{ orderId: id, ...g }]; }) as T);
    const vendorId = /vendor-(?:supply|stock)\/([^/]+)\//.exec(path)?.[1] ?? '';
    if (path.endsWith('/items')) return Promise.resolve((this.items.get(vendorId) ?? []) as T);
    if (path.includes('/batches')) return Promise.resolve((this.stock.get(vendorId) ?? []) as T);
    return Promise.resolve([] as T);
  }

  page(_service: string, path: string): Promise<{ items: object[]; nextCursor: null }> {
    const vendorId = /vendor-team\/([^?]+)/.exec(path)?.[1] ?? '';
    return Promise.resolve({ items: this.members.get(vendorId) ?? [], nextCursor: null });
  }
}

const caller = (vendorId: string, ...perms: string[]): VendorCaller => ({ userId: randomUUID(), vendorId, ip: '127.0.0.1', requestId: 'it', has: (k) => perms.includes(k) });
const item = (variantId: string) => ({ variantId, productId: randomUUID(), name: 'ND Lasota vaccine', variantName: '1000 doses', packSize: '1000', packUnit: 'doses', unitsPerPack: 1, categoryId: randomUUID(), brandName: 'Venky', rev: '1.1', changedAt: new Date(), status: 'ACTIVE' });

describe.skipIf(DB_URL === undefined)('insights (D-79 P10)', () => {
  let app: FastifyInstance;
  const up = new FakeUpstreams();
  const db = () => app.diContainer.resolve('db');
  const sales = () => app.diContainer.resolve('settlementSales');
  const demand = () => app.diContainer.resolve('demandService');
  const reports = () => app.diContainer.resolve('reportsService');
  const vendorId = randomUUID();
  const variantId = randomUUID();

  /** 70 weeks of sales: 10 units a week at NODE; this month half the orders from 30 farms in one district, a few from another. */
  const seed = async () => {
    await db().vndProfile.create({ data: { id: vendorId, tradeName: 'IT Insights Vendor', categoryIds: [], status: 'ACTIVE', email: 'accounts@itvendor.co.in' } });
    const now = Date.now();
    const rows = [];
    for (let w = 1; w <= 70; w += 1) {
      const orderId = randomUUID();
      rows.push({ titleEventId: randomUUID(), kind: 'TRANSFER', vendorId, warehouseId: NODE, variantId, orderId, qty: 10, status: 'SETTLED', occurredAt: new Date(now - w * WEEK) });
    }
    const thisMonth = new Date(Date.now() + 19_800_000).toISOString().slice(0, 7);
    const monthStart = new Date(`${thisMonth}-01T00:00:00+05:30`).getTime();
    for (let i = 0; i < 30; i += 1) {
      const orderId = randomUUID();
      up.geo.set(orderId, { farmId: randomUUID(), district: 'West Godavari' });
      rows.push({ titleEventId: randomUUID(), kind: 'TRANSFER', vendorId, warehouseId: NODE, variantId, orderId, qty: 1, status: 'SETTLED', occurredAt: new Date(monthStart + 60_000 * (i + 1)) });
    }
    for (let i = 0; i < 3; i += 1) {
      const orderId = randomUUID();
      up.geo.set(orderId, { farmId: randomUUID(), district: 'Krishna' });
      rows.push({ titleEventId: randomUUID(), kind: 'TRANSFER', vendorId, warehouseId: NODE, variantId, orderId, qty: 2, status: 'SETTLED', occurredAt: new Date(monthStart + 120_000 * (i + 1)) });
    }
    await db().vndPayable.createMany({ data: rows });
    up.items.set(vendorId, [item(variantId)]);
    up.stock.set(vendorId, [{ batchId: randomUUID(), warehouseId: NODE, node: 'Tanuku', variantId, categoryId: null, sku: 'ND-1000', item: 'ND Lasota vaccine', pack: '1000 doses', batch: 'B1', units: 5, available: 5, held: 0, expired: 0, expiresOn: null, receivedAt: '2026-01-01', daysToExpiry: 200, tier: null, weeklyOfftake: 10, writeOffUnits: 0, price: '100.00' }]);
  };

  beforeAll(async () => {
    app = await buildTestApp({ upstreams: up });
    await seed();
    // A Sunday's run rebuilds the whole history, also when this database already has rollups.
    await sales().nightly(new Date(Date.now() - new Date(Date.now() + 19_800_000).getUTCDay() * 86_400_000));
  });
  afterAll(async () => {
    await app.close();
  });

  it('rollups + forecast: a year of history gives a seasonal-naive forecast with weeks of cover', async () => {
    const f = await demand().forecast(vendorId, variantId);
    expect(f.status).toBe('OK');
    expect(f.weeksAvailable).toBeGreaterThanOrEqual(52);
    expect(f.points.filter((p) => p.actual === null)).toHaveLength(12);
    expect(f.weeksOfCover).not.toBeNull();
    const list = await demand().skus(vendorId, { limit: 10 });
    expect(list.items).toMatchObject([{ sku: variantId, item: 'ND Lasota vaccine', confidence: 'MEDIUM' }]);
  });

  it('territory: under 25 buying farms the cell is hidden; another vendor sees nothing (404)', async () => {
    const t = await demand().territoryOfftake(vendorId, variantId);
    const thisMonthIdx = t.months.length - 1;
    expect(t.rows.find((r) => r.territory === 'West Godavari')?.values[thisMonthIdx]).toBe(30);
    expect(t.rows.find((r) => r.territory === 'Krishna')?.values[thisMonthIdx]).toBeNull();
    await expect(demand().territoryOfftake(randomUUID(), variantId)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('replenishment: one suggestion per node per day; reject needs one decision', async () => {
    expect(await demand().replenishOne(vendorId)).toBe(1);
    expect(await demand().replenishOne(vendorId)).toBe(1); // re-run: nothing added twice
    const open = await demand().suggestions(vendorId, { limit: 10 });
    expect(open.items).toHaveLength(1);
    expect(open.items[0]).toMatchObject({ forecastQty: 40, stockQty: 5, suggestedQty: 35, node: 'Tanuku' });
    const id = open.items[0]?.suggestionId ?? '';
    const vc = caller(vendorId, 'vendor_portal.reports', 'vendor_portal.procurement');
    // no agreed rate → 409 NO_RATE and the suggestion stays OPEN
    await expect(demand().accept(vc, id)).rejects.toMatchObject({ statusCode: 409 });
    expect((await demand().suggestions(vendorId, { limit: 10 })).items).toHaveLength(1);
    const [a, b] = await Promise.allSettled([demand().reject(vc, id, 'Stock coming from another node'), demand().reject(vc, id, 'duplicate click')]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    await expect(demand().accept(caller(randomUUID(), 'vendor_portal.procurement'), id)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('export: background job → private file → download; permission and vendor checked', async () => {
    const vc = caller(vendorId, 'vendor_portal.reports', 'vendor_finance.view');
    const job = await reports().export(vc, 'sales-by-sku', { format: 'XLSX' });
    expect(job.status).toBe('QUEUED');
    await reports().run(job.jobId);
    const done = await reports().status(vc, job.jobId);
    expect(done).toMatchObject({ status: 'READY', downloadUrl: `/v1/vendor/reports/exports/${job.jobId}/download` });
    const file = await reports().download(vc, job.jobId);
    expect(file.body.subarray(0, 2).toString()).toBe('PK');
    await expect(reports().download(caller(randomUUID(), 'vendor_finance.view'), job.jobId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(reports().download(caller(vendorId, 'vendor_portal.reports'), job.jobId)).rejects.toMatchObject({ statusCode: 403 });
    expect((await reports().catalogue(caller(vendorId, 'vendor_portal.view'))).map((r) => r.reportKey)).toEqual(['scorecard']);
  });

  it('schedules: recipients limited to portal users / company domain; the sweeper starts a due one', async () => {
    up.members.set(vendorId, [{ userId: randomUUID(), name: 'Ravi', email: 'ravi@gmail.com', mobileMasked: null, roleKey: 'vendor_admin', mfa: 'ON', status: 'ACTIVE', lastSeenAt: null }]);
    const vc = caller(vendorId, 'vendor_portal.reports', 'vendor_finance.view');
    await expect(reports().createSchedule(vc, { reportKey: 'payouts', frequency: 'DAILY', format: 'PDF', recipients: ['someone@gmail.com'] })).rejects.toMatchObject({ statusCode: 422 });
    const s = await reports().createSchedule(vc, { reportKey: 'payouts', frequency: 'DAILY', format: 'PDF', recipients: ['ravi@gmail.com', 'ops@itvendor.co.in'] });
    await db().vndReportSchedule.update({ where: { id: s.scheduleId }, data: { nextRunAt: new Date(Date.now() - 60_000) } });
    await reports().sweep();
    const made = await db().vndReportExport.findMany({ where: { scheduleId: s.scheduleId }, select: { id: true, status: true } });
    expect(made).toHaveLength(1);
    const after = await db().vndReportSchedule.findUnique({ where: { id: s.scheduleId } });
    expect(after?.nextRunAt.getTime()).toBeGreaterThan(Date.now());
  });
});
