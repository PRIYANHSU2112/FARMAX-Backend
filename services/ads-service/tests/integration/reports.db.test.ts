import { randomUUID } from 'node:crypto';

import type { EventEnvelope } from '@farmx/infra/events';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { FarmTargeting, InternalOrder } from '../../src/adapters/catalog-clients.js';
import { istDay } from '../../src/adapters/clock.js';
import {
  KEY,
  SIGNED,
  addDays,
  brandId,
  fakes,
  mandal,
  productId,
  readyCreative,
  run,
  variantId,
} from './fixtures.js';
import { DB_URL, buildTestApp, call, customerUser, data, staff, vendorUser } from './harness.js';

interface Booking {
  id: string;
  bookingNo: string;
  version: number;
  status: string;
  invoiceId: string | null;
  audience: { seatMandals: string[] };
}

const NODE = randomUUID();
const today = istDay();

/**
 * Phase 5 (D-73): vendor performance (summary, funnel, territory with small cells hidden), XLSX /
 * PDF export (audited), report schedules, campaign rollups, overview, and the admin stats /
 * results / revenue / health / GST register, against real Postgres.
 */
describe.skipIf(DB_URL === undefined)('ads reports and insights (Postgres)', () => {
  let app: FastifyInstance;
  const adOps = staff('ads.view', 'ads.configure', 'ads.authorize');
  const validator = staff('ads.view', 'ads.validate');
  const targets = new Map<string, FarmTargeting>();
  const orders = new Map<string, InternalOrder>();
  let vendor: string;
  let advertiserId: string;
  let b: Booking;
  let m: string;
  const range = `from=${today}&to=${today}`;
  const day = (d: number) => addDays(today, d);
  const db = () => app.diContainer.resolve('db');
  const event = (type: string, d: object): EventEnvelope => ({
    id: randomUUID(),
    type,
    version: 1,
    occurredAt: new Date().toISOString(),
    source: 'it',
    correlationId: randomUUID(),
    data: d,
  });
  const handle = (type: string, d: object) =>
    app.diContainer.resolve('runInTransaction')(async (tx) => {
      const handlers = app.diContainer.cradle.insightsService.eventHandlers();
      await handlers[type]?.(event(type, d), tx);
    });
  const get = async <T>(url: string, user: string) => {
    const res = await call(app, 'GET', url, { user });
    expect(res.statusCode, res.body).toBe(200);
    return data<T>(res);
  };

  beforeAll(async () => {
    app = await buildTestApp({
      ...fakes,
      farmClient: {
        ...fakes.farmClient,
        targeting: (userId: string) =>
          Promise.resolve(
            targets.get(userId) ?? { ageBand: null, personalizedOffers: false, farms: [] },
          ),
        mandalNodes: (keys: string[]) =>
          Promise.resolve(keys.map((mandalKey) => ({ mandalKey, nodeIds: [NODE] }))),
      },
      orderClient: { order: (id: string) => Promise.resolve(orders.get(id)) },
    });
    const adv = await call(app, 'POST', '/admin/ads/advertisers', {
      user: adOps,
      payload: {
        name: `IT reports ${run}`,
        legalName: `IT Reports ${run} Private Limited`,
        stateCode: 'AP',
        billingAddress: {
          line1: 'Plot 4',
          city: 'Eluru',
          pinCode: '534001',
          state: 'Andhra Pradesh',
        },
        licences: [],
        brandIds: [brandId],
        kycVerified: true,
      },
    });
    advertiserId = data<{ id: string }>(adv).id;
    vendor = vendorUser({ [advertiserId]: ['vendor_ads.view', 'vendor_ads.manage'] });
    const top = await call(app, 'POST', '/vendor/ads/wallet/topups', {
      user: vendor,
      key: KEY(),
      payload: { amount: '99000' },
    });
    await call(app, 'POST', `/vendor/ads/wallet/topups/${data<{ id: string }>(top).id}/verify`, {
      user: vendor,
      key: KEY(),
      payload: SIGNED,
    });

    // One P4 booking: paid, authorised, validated, moved to start today, LIVE at day-open.
    m = mandal('rp1');
    const created = data<Booking>(
      await call(app, 'POST', '/vendor/ads/bookings', {
        user: vendor,
        key: KEY(),
        payload: {
          campaignName: `IT ${run}`,
          objective: 'PRODUCT_PROMOTION',
          productId,
          variantId,
        },
      }),
    );
    await call(app, 'PATCH', `/vendor/ads/bookings/${created.id}`, {
      user: vendor,
      key: KEY(),
      payload: {
        expectedVersion: created.version,
        audience: { mandalKeys: [m] },
        placementCode: 'P4_FEED_CARD',
        days: [day(20), day(21)],
        creativeId: await readyCreative(app, vendor),
      },
    });
    await call(app, 'POST', `/vendor/ads/bookings/${created.id}/hold`, {
      user: vendor,
      key: KEY(),
    });
    await call(app, 'POST', `/vendor/ads/bookings/${created.id}/pay`, {
      user: vendor,
      key: KEY(),
      payload: { method: 'WALLET' },
    });
    const a = await call(app, 'POST', `/admin/ads/bookings/${created.id}/authorize`, {
      user: adOps,
      key: KEY(),
      payload: {
        expectedVersion: data<Booking>(
          await call(app, 'GET', `/admin/ads/bookings/${created.id}`, { user: adOps }),
        ).version,
      },
    });
    expect(a.statusCode, a.body).toBe(200);
    const v = await call(app, 'POST', `/admin/ads/bookings/${created.id}/approve-content`, {
      user: validator,
      key: KEY(),
      payload: { expectedVersion: data<Booking>(a).version },
    });
    expect(data<Booking>(v).status).toBe('SCHEDULED');
    await db().$executeRaw`
      UPDATE "ad_booking_days" SET "day" = "day" - (SELECT "startDate" FROM "ad_bookings" WHERE "id" = ${created.id}::uuid) + ${today}::date
      WHERE "bookingId" = ${created.id}::uuid`;
    await db().$executeRaw`
      UPDATE "ad_bookings" SET "days" = ARRAY[${today}::date, ${day(1)}::date],
        "startDate" = ${today}::date, "endDate" = ${day(1)}::date
      WHERE "id" = ${created.id}::uuid`;
    await app.diContainer.resolve('servingService').dayOpen(today);
    b = data<Booking>(await call(app, 'GET', `/admin/ads/bookings/${created.id}`, { user: adOps }));
    expect(b.status).toBe('LIVE');

    // A real farmer: served, one view and one tap, then an order in 7 days.
    const user = customerUser();
    targets.set(user, {
      ageBand: 'AGE_31_45',
      personalizedOffers: true,
      farms: [
        {
          farmId: randomUUID(),
          mandalKey: m,
          pinCode: '534001',
          productionTypes: ['BROILER'],
          b2c: false,
          primaryNodeId: NODE,
          backupNodeId: null,
        },
      ],
    });
    const served = data<{ bookingId: string; serveToken: string }[]>(
      await call(app, 'GET', '/ads/serve?placement=P4_FEED_CARD&limit=10', { user }),
    ).find((s) => s.bookingId === b.id);
    const at = new Date().toISOString();
    await call(app, 'POST', '/ads/events', {
      user,
      payload: {
        events: ['IMPRESSION', 'CLICK'].map((type) => ({
          eventId: randomUUID(),
          serveToken: served?.serveToken,
          type,
          at,
        })),
      },
    });
    const orderId = randomUUID();
    orders.set(orderId, {
      id: orderId,
      orderNo: `ORD-${orderId.slice(0, 6)}`,
      userId: user,
      farmId: randomUUID(),
      status: 'CONFIRMED',
      createdAt: new Date(Date.now() + 60_000).toISOString(),
      lines: [{ variantId, qty: 4, lineTotal: '1680.00' }],
    });
    await app.diContainer.resolve('trackingService').attributeOrder(orderId);

    // Test-only: 30 more broiler farms and 3 layer farms saw it (2 views each).
    for (const [type, count] of [
      ['BROILER', 30],
      ['LAYER', 3],
    ] as const)
      for (let i = 0; i < count; i += 1)
        await db().adFarmReachDaily.create({
          data: {
            bookingId: b.id,
            day: new Date(`${today}T00:00:00Z`),
            farmId: randomUUID(),
            userId: randomUUID(),
            mandalKey: m,
            productionType: type,
            impressions: 2,
          },
        });
    await app.diContainer.resolve('bookingsLifecycle').dayClose(today);
  });

  afterAll(async () => {
    await app.close();
  });

  it('summary, funnel and territory: views, farms, orders, spend; cells under 25 farms hidden', async () => {
    const att = await db().adAttribution.findFirst({ where: { bookingId: b.id } });
    expect([att?.mandalKey, att?.productionType]).toEqual([m, 'BROILER']);

    const s = await get<Record<string, unknown>>(
      `/vendor/ads/performance/summary?${range}`,
      vendor,
    );
    expect(s).toMatchObject({
      impressions: 67,
      uniqueFarms: 34,
      clicks: 1,
      orders: 1,
      gmv: '1680.00',
      attributedGmv: '1680.00',
    });
    expect(Number(s.spend)).toBeGreaterThan(0);
    expect(s.roas).toBe(Math.round((1680 / Number(s.spend)) * 100) / 100);

    const f = await get<{ steps: { step: string; count: number }[]; weekly: unknown[] }>(
      `/vendor/ads/performance/funnel?${range}`,
      vendor,
    );
    expect(f.steps.map((x) => x.count)).toEqual([67, 34, 1, 0, 0, 1]);
    expect(f.weekly).toHaveLength(1);

    const t = await get<{
      mandals: { mandalKey: string; farms: number; orders: number }[];
      productionTypes: { productionType: string }[];
      hiddenProductionTypes: number;
    }>(`/vendor/ads/performance/by-territory?${range}`, vendor);
    expect(t.mandals.map((x) => [x.mandalKey, x.farms, x.orders])).toEqual([[m, 34, 1]]);
    expect(t.productionTypes.map((x) => x.productionType)).toEqual(['BROILER']);
    expect(t.hiddenProductionTypes).toBe(1);

    const other = await get<{ impressions: number }>(
      `/vendor/ads/performance/summary?${range}&territoryCode=ZZ`,
      vendor,
    );
    expect(other.impressions).toBe(0);
    for (const q of [`from=${today}&to=${day(-1)}`, `from=${day(-400)}&to=${today}`])
      expect(
        (await call(app, 'GET', `/vendor/ads/performance/summary?${q}`, { user: vendor }))
          .statusCode,
      ).toBe(422);
  });

  it('export XLSX and PDF, each audited', async () => {
    const x = await call(app, 'GET', `/vendor/ads/performance/export?${range}&format=xlsx`, {
      user: vendor,
    });
    expect(x.statusCode).toBe(200);
    expect(x.headers['content-type']).toContain('spreadsheetml');
    expect(x.rawPayload.subarray(0, 2).toString()).toBe('PK');
    const p = await call(app, 'GET', `/vendor/ads/performance/export?${range}&format=pdf`, {
      user: vendor,
    });
    expect(p.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
    expect(
      await db().adAuditLog.count({ where: { action: 'report.exported', targetId: advertiserId } }),
    ).toBe(2);
  });

  it('overview and campaigns roll up spend, views and orders', async () => {
    const o = await get<{
      bookings: { live: number };
      wallet: { cashPaise: number };
      nextOpenDays: { placementCode: string; days: unknown[] }[];
      runwayDays: number | null;
    }>('/vendor/ads/overview', vendor);
    expect(o.bookings.live).toBe(1);
    expect(o.nextOpenDays.map((n) => n.placementCode)).toEqual(['P1_HOME_HERO', 'P5_INTERSTITIAL']);
    const c = await get<{ impressions: number; orders: number; bookings: number }[]>(
      '/vendor/ads/campaigns',
      vendor,
    );
    expect(c[0]).toMatchObject({ impressions: 67, orders: 1, bookings: 1 });
  });

  it('report schedules: due run sends ads.report_ready.v1 once; stop; another vendor cannot', async () => {
    const res = await call(app, 'POST', '/vendor/ads/report-schedules', {
      user: vendor,
      key: KEY(),
      payload: { cadence: 'WEEKLY', format: 'pdf' },
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = data<{ id: string }>(res).id;
    expect(
      (await get<{ id: string }[]>('/vendor/ads/report-schedules', vendor)).map((r) => r.id),
    ).toContain(id);
    await db().adReportSchedule.update({
      where: { id },
      data: { nextRunAt: new Date(Date.now() - 60_000) },
    });
    const reports = app.diContainer.resolve('reportsService');
    expect(await reports.sendDue()).toBeGreaterThanOrEqual(1);
    await reports.sendDue();
    const sent = await db().$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS "n" FROM "outbox_events"
      WHERE "type" = 'ads.report_ready.v1' AND "payload"->'data'->>'scheduleId' = ${id}`;
    expect(sent[0]?.n).toBe(1);
    const next = await db().adReportSchedule.findUnique({ where: { id } });
    expect(next?.nextRunAt.getTime()).toBeGreaterThan(Date.now());

    // A vendor without an advertiser is stopped by the guard (D-79).
    const stranger = vendorUser({ [randomUUID()]: ['vendor_ads.view', 'vendor_ads.manage'] });
    expect(
      (
        await call(app, 'DELETE', `/vendor/ads/report-schedules/${id}`, {
          user: stranger,
          key: KEY(),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await call(app, 'DELETE', `/vendor/ads/report-schedules/${id}`, {
          user: vendor,
          key: KEY(),
        })
      ).statusCode,
    ).toBe(200);
  });

  it('admin: booking / wallet stats, results, revenue, health and the GST register', async () => {
    const bs = await get<{ total: number; byStatus: Record<string, number> }>(
      `/admin/ads/bookings/stats?${range}`,
      adOps,
    );
    expect(bs.byStatus.LIVE).toBeGreaterThanOrEqual(1);
    const ws = await get<{ reconciliation: { inStep: boolean } }>(
      `/admin/ads/wallets/stats?${range}`,
      adOps,
    );
    expect(ws.reconciliation.inStep).toBe(true);

    const results = await get<{ id: string; impressions: number; orders: number }[]>(
      `/admin/ads/results?${range}&advertiserId=${advertiserId}`,
      adOps,
    );
    expect(results.map((r) => [r.id, r.impressions, r.orders])).toEqual([[b.id, 67, 1]]);

    const rev = await get<{
      kpis: { revenue: string; activeAdvertisers: number };
      heatGrid: { placementCode: string; sold: number; offered: number }[];
      topAdvertisers: { advertiserId: string | null }[];
    }> // Seats stay on the booked days (20–21 ahead); the test moved only the slot-days to today.
    (`/admin/ads/insights/revenue?from=${today}&to=${day(21)}`, adOps);
    expect(Number(rev.kpis.revenue)).toBeGreaterThan(0);
    expect(rev.kpis.activeAdvertisers).toBeGreaterThanOrEqual(1);
    expect(rev.heatGrid.some((h) => h.placementCode === 'P4_FEED_CARD' && h.sold > 0)).toBe(true);

    // D-76 #68–#71 read the same revenue (one cache entry) plus credited ad orders.
    const span = `from=${today}&to=${day(21)}`;
    const am = await get<{
      metrics: { key: string; value: number | null; numerator?: number; denominator?: number }[];
      byPlacement: { placementCode: string; sold: number }[];
    }>(`/admin/ads/metrics?${span}`, adOps);
    const k = (key: string) => am.metrics.find((x) => x.key === key);
    expect(k('k13')?.numerator).toBe(rev.heatGrid.reduce((a, x) => a + x.sold, 0));
    expect(k('k13')?.denominator).toBe(rev.heatGrid.reduce((a, x) => a + x.offered, 0));
    expect(am.byPlacement.find((p) => p.placementCode === 'P4_FEED_CARD')?.sold).toBeGreaterThan(0);
    expect(k('impressions')?.value).toBeGreaterThanOrEqual(67);
    expect(k('adOrders')?.value).toBeGreaterThanOrEqual(1);
    // #4 is a Finance read: ads.view alone is not enough.
    expect(
      (await call(app, 'GET', `/admin/ads/metrics/revenue?${span}`, { user: adOps })).statusCode,
    ).toBe(403);
    const net = await get<{ metrics: { key: string; value: number | null; available: boolean }[] }>(
      `/admin/ads/metrics/revenue?${span}`,
      staff('reports.view'),
    );
    expect(net.metrics.find((x) => x.key === 'netRevenue')?.value).toBe(Number(rev.kpis.revenue));
    expect(net.metrics.find((x) => x.key === 'vendorFees')?.available).toBe(false);

    const h = await get<{
      funnel: { step: string; count: number }[];
      kpis: Record<string, unknown>;
    }>(`/admin/ads/insights/health?${range}&advertiserId=${advertiserId}`, adOps);
    const step = (s: string) => h.funnel.find((x) => x.step === s)?.count;
    expect([step('STARTED'), step('PAID'), step('LIVE')]).toEqual([1, 1, 1]);
    expect(h.kpis.firstPassApproval).toBe(1);
    expect(h.kpis.ticketsPer100Bookings).toBeNull();

    const csv = await call(
      app,
      'GET',
      `/admin/ads/invoices/export.csv?from=${today}T00:00:00%2B05:30&to=${day(1)}T00:00:00%2B05:30`,
      { user: adOps },
    );
    expect(csv.statusCode, csv.body).toBe(200);
    expect(csv.body.startsWith('﻿Number,Type,Date')).toBe(true);
    const inv = await db().adInvoice.findUnique({ where: { id: b.invoiceId ?? '' } });
    expect(csv.body).toContain(inv?.number ?? 'missing');
    expect(
      await db().adAuditLog.count({ where: { action: 'invoices.exported' } }),
    ).toBeGreaterThanOrEqual(1);
  });

  it('day counters: marketplace GMV, ad tickets, audience steps', async () => {
    const totals = () => app.diContainer.resolve('insightsRepository').totals(today, today);
    const before = await totals();
    await handle('order.paid.v1', {
      orderId: randomUUID(),
      orderNo: 'x',
      reservationId: null,
      paymentId: randomUUID(),
      amount: '1000.50',
    });
    await handle('support.ticket_created.v1', { topicCode: 'ADS' });
    await handle('support.ticket_created.v1', { topicCode: 'ORDERS' });
    await call(app, 'POST', '/vendor/ads/audience/estimate', {
      user: vendor,
      key: KEY(),
      payload: { mandalKeys: [mandal('rp-none')] },
    });
    await new Promise((r) => setTimeout(r, 50));
    const after = await totals();
    expect(after.gmvPaise - before.gmvPaise).toBe(100050n);
    expect(after.adTickets - before.adTickets).toBe(1);
    expect(after.audienceChecks - before.audienceChecks).toBe(1);
  });

  it('retention moves farm rows past 180 days into cells with the same totals (settled cells not doubled)', async () => {
    const old = day(-200);
    const cellMandal = mandal('rp-old');
    await db().adFarmReachDaily.createMany({
      data: [2, 3, 0].map((i) => ({
        bookingId: b.id,
        day: new Date(`${old}T00:00:00Z`),
        farmId: randomUUID(),
        userId: randomUUID(),
        mandalKey: cellMandal,
        productionType: 'BROILER',
        impressions: i,
        clicks: i > 0 ? 1 : 0,
      })),
    });
    // Settle already wrote this day's cells from the farm rows.
    await app.diContainer.resolve('runInTransaction')((tx) =>
      app.diContainer.resolve('trackingRepository').rollup(tx, b.id, old),
    );
    await app.diContainer.resolve('trackingService').retention();
    const cell = await db().adDeliveryCell.findFirst({
      where: { bookingId: b.id, mandalKey: cellMandal },
    });
    expect(cell).toMatchObject({ impressions: 5, clicks: 2, farms: 2 });
    expect(await db().adFarmReachDaily.count({ where: { mandalKey: cellMandal } })).toBe(0);
  });

  it('hot reads stay fast with volume (p95 of 30: lists ≤ 50 ms, reports ≤ 200 ms, cache cold)', async () => {
    // Test-only volume, removed at the end: 20,000 farm-days on the live booking, 300 more bookings.
    const loadMandal = mandal('rp-load');
    await db().$executeRaw`
      INSERT INTO "ad_farm_reach_daily"
        ("bookingId", "day", "farmId", "userId", "mandalKey", "productionType", "impressions", "clicks")
      SELECT ${b.id}::uuid, ${today}::date, gen_random_uuid(), gen_random_uuid(), ${loadMandal},
        'BROILER', 1 + g % 3, (g % 20 = 0)::int
      FROM generate_series(1, 20000) g`;
    await db().$executeRaw`
      INSERT INTO "ad_bookings"
      SELECT (jsonb_populate_record(NULL::"ad_bookings", to_jsonb(x) || jsonb_build_object(
        'id', gen_random_uuid(), 'bookingNo', ${`L${run}-`} || g,
        'status', 'COMPLETED', 'resultsFinalAt', now()))).*
      FROM "ad_bookings" x, generate_series(1, 300) g WHERE x."id" = ${b.id}::uuid`;
    const farmer = customerUser();
    targets.set(farmer, {
      ageBand: 'AGE_31_45',
      personalizedOffers: true,
      farms: [
        {
          farmId: randomUUID(),
          mandalKey: m,
          pinCode: '534001',
          productionTypes: ['BROILER'],
          b2c: false,
          primaryNodeId: NODE,
          backupNodeId: null,
        },
      ],
    });
    const p95 = async (url: (i: number) => string, user: string) => {
      const ms: number[] = [];
      for (let i = 0; i < 30; i += 1) {
        const t0 = performance.now();
        const r = await call(app, 'GET', url(i), { user });
        ms.push(performance.now() - t0);
        expect(r.statusCode, r.body).toBe(200);
      }
      return ms.sort((x, y) => x - y)[28] ?? 0;
    };
    // Cached insights: a new range each call, so every call misses the 60 s cache.
    const cold = (path: string) => (i: number) => `${path}?from=${day(-i)}&to=${today}`;
    const checks: [string, (i: number) => string, string, number][] = [
      ['vendor bookings', () => '/vendor/ads/bookings?limit=50', vendor, 50],
      ['vendor campaigns', () => '/vendor/ads/campaigns?limit=50', vendor, 50],
      ['vendor booking', () => `/vendor/ads/bookings/${b.id}`, vendor, 50],
      ['admin bookings', () => '/admin/ads/bookings?limit=50', adOps, 50],
      ['farmer serve', () => '/ads/serve?placement=P4_FEED_CARD&limit=10', farmer, 50],
      ['vendor overview', () => '/vendor/ads/overview', vendor, 200],
      ['vendor summary', () => `/vendor/ads/performance/summary?${range}`, vendor, 200],
      ['vendor funnel', () => `/vendor/ads/performance/funnel?${range}`, vendor, 200],
      ['vendor territory', () => `/vendor/ads/performance/by-territory?${range}`, vendor, 200],
      ['admin results', () => `/admin/ads/results?${range}&limit=50`, adOps, 200],
      ['booking stats', () => `/admin/ads/bookings/stats?${range}`, adOps, 200],
      ['wallet stats', () => `/admin/ads/wallets/stats?${range}`, adOps, 200],
      ['revenue (cold)', cold('/admin/ads/insights/revenue'), adOps, 200],
      ['health (cold)', cold('/admin/ads/insights/health'), adOps, 200],
      ['ad metrics (cold)', cold('/admin/ads/metrics'), adOps, 200],
    ];
    try {
      const seen: string[] = [];
      for (const [name, url, user, limit] of checks) {
        const p = await p95(url, user);
        seen.push(`${name} ${p.toFixed(0)}ms`);
        expect(p, `${name}: p95 ${p.toFixed(1)} ms > ${String(limit)} ms`).toBeLessThan(limit);
      }
      process.stdout.write(`ads p95: ${seen.join(' · ')}
`);
    } finally {
      await db().$executeRaw`DELETE FROM "ad_bookings" WHERE "bookingNo" LIKE ${`L${run}-%`}`;
      await db().$executeRaw`DELETE FROM "ad_farm_reach_daily" WHERE "mandalKey" = ${loadMandal}`;
    }
  }, 180_000);
});
