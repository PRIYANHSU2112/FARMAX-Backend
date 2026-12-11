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
import {
  DB_URL,
  buildTestApp,
  call,
  customerUser,
  data,
  reasonOf,
  staff,
  vendorUser,
} from './harness.js';

interface Booking {
  id: string;
  status: string;
  version: number;
  audience: { seatMandals: string[] };
  serving: {
    pauseCauses: string[];
    conditions: Record<string, unknown>;
    resultsFinalAt: string | null;
  };
  money: { totalPaise: number };
  invoiceId: string | null;
  slotDays?: { day: string; credited: boolean; downMinutes: number | null }[];
  documents?: { kind: string }[];
}
interface Served {
  bookingId: string;
  serveToken: string;
  chip: { variant: { sellingPrice: string | null } | null } | null;
}

const NODE = randomUUID();
const BACKUP = randomUUID();
const OTHER = randomUUID();
const today = istDay();

/**
 * Phase 4 (D-73): serving conditions, the farmer-app serve + events, day close / settle money,
 * attribution and the vendor's cancel / date change / make-good, against real Postgres.
 */
describe.skipIf(DB_URL === undefined)('ads serving and tracking (Postgres)', () => {
  let app: FastifyInstance;
  const adOps = staff('ads.view', 'ads.configure', 'ads.authorize', 'ads.adjust');
  const validator = staff('ads.view', 'ads.validate');
  const finance = staff('ads.view', 'ads.adjust_approve');
  const targets = new Map<string, FarmTargeting>();
  const orders = new Map<string, InternalOrder>();
  let vendor: string;
  let n = 0;
  const day = (d: number) => addDays(today, d);

  const db = () => app.diContainer.resolve('db');
  const event = (type: string, data: object): EventEnvelope => ({
    id: randomUUID(),
    type,
    version: 1,
    occurredAt: new Date().toISOString(),
    source: 'it',
    correlationId: randomUUID(),
    data,
  });
  const handle = (type: string, data: object) =>
    app.diContainer.resolve('runInTransaction')(async (tx) => {
      const c = app.diContainer.cradle;
      const handlers = {
        ...c.servingService.eventHandlers(),
        ...c.trackingService.eventHandlers(),
      };
      await handlers[type]?.(event(type, data), tx);
    });
  const detail = async (id: string) =>
    data<Booking>(await call(app, 'GET', `/admin/ads/bookings/${id}`, { user: adOps }));
  const wallet = async () =>
    data<{ cashPaise: number }>(await call(app, 'GET', '/vendor/ads/wallet', { user: vendor }));

  const farmer = (m: string, o: Partial<FarmTargeting['farms'][number]> = {}, offers = true) => {
    const user = customerUser();
    targets.set(user, {
      ageBand: 'AGE_31_45',
      personalizedOffers: offers,
      farms: [
        {
          farmId: randomUUID(),
          mandalKey: m,
          pinCode: '534001',
          productionTypes: ['BROILER'],
          b2c: false,
          primaryNodeId: NODE,
          backupNodeId: BACKUP,
          ...o,
        },
      ],
    });
    return user;
  };

  /** Paid from the wallet, authorised and validated → SCHEDULED (days 20–21 ahead). */
  const scheduled = async (approve = true): Promise<Booking> => {
    const m = mandal(`sv${String((n += 1))}`);
    const created = await call(app, 'POST', '/vendor/ads/bookings', {
      user: vendor,
      key: KEY(),
      payload: { campaignName: `IT ${run}`, objective: 'PRODUCT_PROMOTION', productId, variantId },
    });
    const b = data<Booking>(created);
    const patched = await call(app, 'PATCH', `/vendor/ads/bookings/${b.id}`, {
      user: vendor,
      key: KEY(),
      payload: {
        expectedVersion: b.version,
        audience: { mandalKeys: [m] },
        placementCode: 'P4_FEED_CARD',
        days: [day(20), day(21)],
        creativeId: await readyCreative(app, vendor),
      },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    await call(app, 'POST', `/vendor/ads/bookings/${b.id}/hold`, { user: vendor, key: KEY() });
    const paid = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/pay`, {
      user: vendor,
      key: KEY(),
      payload: { method: 'WALLET' },
    });
    expect(paid.statusCode, paid.body).toBe(200);
    if (!approve) return detail(b.id);
    const a = await call(app, 'POST', `/admin/ads/bookings/${b.id}/authorize`, {
      user: adOps,
      key: KEY(),
      payload: { expectedVersion: (await detail(b.id)).version },
    });
    const v = await call(app, 'POST', `/admin/ads/bookings/${b.id}/approve-content`, {
      user: validator,
      key: KEY(),
      payload: { expectedVersion: data<Booking>(a).version },
    });
    expect(data<Booking>(v).status).toBe('SCHEDULED');
    return detail(b.id);
  };

  /** Test-only: moves a booking's days to start today (the API books from tomorrow). */
  const startToday = async (id: string) => {
    await db().$executeRaw`
      UPDATE "ad_booking_days" SET "day" = "day" - (SELECT "startDate" FROM "ad_bookings" WHERE "id" = ${id}::uuid) + ${today}::date
      WHERE "bookingId" = ${id}::uuid`;
    await db().$executeRaw`
      UPDATE "ad_bookings" SET "days" = ARRAY[${today}::date, ${day(1)}::date],
        "startDate" = ${today}::date, "endDate" = ${day(1)}::date
      WHERE "id" = ${id}::uuid`;
  };

  const live = async () => {
    const b = await scheduled();
    await startToday(b.id);
    await app.diContainer.resolve('servingService').dayOpen(today);
    return detail(b.id);
  };

  const serve = (user: string) =>
    call(app, 'GET', '/ads/serve?placement=P4_FEED_CARD&limit=10', { user });
  const servedTo = async (user: string, bookingId: string) =>
    data<Served[]>(await serve(user)).find((s) => s.bookingId === bookingId);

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
          Promise.resolve(keys.map((mandalKey) => ({ mandalKey, nodeIds: [NODE, BACKUP] }))),
      },
      orderClient: { order: (id: string) => Promise.resolve(orders.get(id)) },
    });
    const adv = await call(app, 'POST', '/admin/ads/advertisers', {
      user: adOps,
      payload: {
        name: `IT serving ${run}`,
        legalName: `IT Serving ${run} Private Limited`,
        stateCode: 'AP',
        billingAddress: {
          line1: 'Plot 9',
          city: 'Eluru',
          pinCode: '534001',
          state: 'Andhra Pradesh',
        },
        licences: [],
        brandIds: [brandId],
        kycVerified: true,
      },
    });
    vendor = vendorUser({
      [data<{ id: string }>(adv).id]: ['vendor_ads.view', 'vendor_ads.manage'],
    });
    const top = await call(app, 'POST', '/vendor/ads/wallet/topups', {
      user: vendor,
      key: KEY(),
      // Below the bonus floor (₹1 lakh): bookings are paid in cash, so credits come back as cash.
      payload: { amount: '99000' },
    });
    await call(app, 'POST', `/vendor/ads/wallet/topups/${data<{ id: string }>(top).id}/verify`, {
      user: vendor,
      key: KEY(),
      payload: SIGNED,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('day-open → LIVE; serve matches the farm and signs a token; events capped at 3 views a day', async () => {
    const b = await live();
    expect(b.status).toBe('LIVE');
    expect(b.serving.conditions).toMatchObject({ inStock: true, licencesValid: true });
    const m = b.audience.seatMandals[0] ?? '';
    const user = farmer(m);
    const ad = await servedTo(user, b.id);
    expect(ad?.chip?.variant?.sellingPrice).toBe('420.00');
    expect(await servedTo(farmer('TST:elsewhere'), b.id)).toBeUndefined();
    expect(await servedTo(farmer(m, {}, false), b.id)).toBeUndefined();
    expect(
      (await call(app, 'GET', '/ads/serve?placement=P4_FEED_CARD', { user: adOps })).statusCode,
    ).toBe(403);
    expect(
      (await call(app, 'GET', '/ads/serve?placement=P2_CATEGORY_BANNER', { user })).statusCode,
    ).toBe(422);

    const token = ad?.serveToken ?? '';
    const at = new Date().toISOString();
    const ev = (type: string, eventId: string = randomUUID()) => ({
      eventId,
      serveToken: token,
      type,
      at,
    });
    const dup = randomUUID();
    const res = await call(app, 'POST', '/ads/events', {
      user,
      payload: {
        events: [
          ev('IMPRESSION', dup),
          ev('IMPRESSION', dup),
          ...Array.from({ length: 4 }, () => ev('IMPRESSION')),
          ev('CLICK'),
          { ...ev('CLICK'), serveToken: 'forged.k.sig' },
        ],
      },
    });
    const counted = data<{ accepted: number; duplicates: number; rejected: { reason: string }[] }>(
      res,
    );
    expect([counted.accepted, counted.duplicates, counted.rejected.map((r) => r.reason)]).toEqual([
      6,
      1,
      ['BAD_TOKEN'],
    ]);
    const again = await call(app, 'POST', '/ads/events', {
      user,
      payload: { events: [ev('IMPRESSION', dup)] },
    });
    expect(data(again)).toMatchObject({ accepted: 0, duplicates: 1 });
    const stolen = await call(app, 'POST', '/ads/events', {
      user: farmer(m),
      payload: { events: [ev('CLICK')] },
    });
    expect(data<{ rejected: { reason: string }[] }>(stolen).rejected[0]?.reason).toBe('NOT_YOURS');

    const reach = await db().adFarmReachDaily.findMany({ where: { bookingId: b.id } });
    expect(reach.map((r) => [r.impressions, r.clicks])).toEqual([[3, 1]]);
    // Seen 5 times today (> cap 3): not served again to this farm.
    expect(await servedTo(user, b.id)).toBeUndefined();
  });

  it('the same event posted ten times at once counts once', async () => {
    const b = await live();
    const user = farmer(b.audience.seatMandals[0] ?? '');
    const ad = await servedTo(user, b.id);
    const event = {
      eventId: randomUUID(),
      serveToken: ad?.serveToken ?? '',
      type: 'IMPRESSION',
      at: new Date().toISOString(),
    };
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', '/ads/events', { user, payload: { events: [event] } }),
      ),
    );
    const counts = results.map((r) => data<{ accepted: number; duplicates: number }>(r));
    expect(counts.reduce((a, c) => a + c.accepted, 0)).toBe(1);
    expect(counts.reduce((a, c) => a + c.duplicates, 0)).toBe(9);
    const reach = await db().adFarmReachDaily.findMany({ where: { bookingId: b.id } });
    expect(reach.map((r) => r.impressions)).toEqual([1]);
  });

  it('day-open reminds the vendor of a licence 30 days before it expires', async () => {
    const res = await call(app, 'POST', '/admin/ads/advertisers', {
      user: adOps,
      payload: {
        name: `IT licence ${run}`,
        legalName: `IT Licence ${run} Private Limited`,
        stateCode: 'AP',
        billingAddress: {
          line1: 'Plot 1',
          city: 'Eluru',
          pinCode: '534001',
          state: 'Andhra Pradesh',
        },
        licences: [{ type: 'DRUG_LICENCE', number: `DL-${run}`, expiresOn: day(30) }],
        brandIds: [brandId],
        kycVerified: true,
      },
    });
    const advertiserId = data<{ id: string }>(res).id;
    await app.diContainer.resolve('servingService').dayOpen(today);
    const rows = await db().$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS "n" FROM "outbox_events"
      WHERE "type" = 'ads.licence_expiring.v1' AND "payload"->'data'->>'advertiserId' = ${advertiserId}
        AND ("payload"->'data'->>'daysLeft')::int = 30`;
    expect(rows[0]?.n).toBe(1);
  });

  it('stock per depot: hidden where the depot is out, paused when every depot is out, resumed on restock', async () => {
    const b = await live();
    const m = b.audience.seatMandals[0] ?? '';
    const withBackup = farmer(m);
    const primaryOnly = farmer(m, { backupNodeId: null });
    const seq = 1;
    await handle('inventory.availability_changed.v1', {
      variantId,
      availableQty: 5,
      inStock: true,
      lowStock: true,
      byNode: [{ nodeId: BACKUP, availableQty: 5, inStock: true }],
      sequence: seq,
    });
    expect(await servedTo(withBackup, b.id)).toBeDefined();
    expect(await servedTo(primaryOnly, b.id)).toBeUndefined();
    expect((await detail(b.id)).status).toBe('LIVE');

    await handle('inventory.availability_changed.v1', {
      variantId,
      availableQty: 0,
      inStock: false,
      lowStock: true,
      byNode: [{ nodeId: OTHER, availableQty: 3, inStock: true }],
      sequence: seq + 1,
    });
    const paused = await detail(b.id);
    expect([paused.status, paused.serving.pauseCauses]).toEqual(['PAUSED', ['STOCK_OUT']]);
    expect(await servedTo(withBackup, b.id)).toBeUndefined();

    // An older stock report changes nothing; a newer one resumes it.
    await handle('inventory.availability_changed.v1', {
      variantId,
      availableQty: 9,
      inStock: true,
      lowStock: false,
      byNode: [{ nodeId: NODE, availableQty: 9, inStock: true }],
      sequence: seq,
    });
    expect((await detail(b.id)).status).toBe('PAUSED');
    await handle('inventory.availability_changed.v1', {
      variantId,
      availableQty: 9,
      inStock: true,
      lowStock: false,
      byNode: [{ nodeId: NODE, availableQty: 9, inStock: true }],
      sequence: seq + 2,
    });
    expect((await detail(b.id)).status).toBe('LIVE');
  });

  it('staff pause: only a staff resume clears it; a recall stays until staff resume it', async () => {
    const b = await live();
    const pause = (action: string) =>
      call(app, 'POST', `/admin/ads/bookings/${b.id}/${action}`, {
        user: adOps,
        key: KEY(),
        payload: { reason: 'Checking a complaint' },
      });
    expect(data<Booking>(await pause('pause')).serving.pauseCauses).toEqual(['ADMIN']);
    expect(reasonOf(await pause('pause'))).toBe('ALREADY_PAUSED');
    await handle('quality.batch_recalled.v1', {
      decisionId: randomUUID(),
      batchId: randomUUID(),
      batchNo: 'B-1',
      variantId,
      productName: 'Lasota vaccine',
      cnNos: [],
      buyers: [],
    });
    expect((await detail(b.id)).serving.pauseCauses).toEqual(['ADMIN', 'RECALL']);
    const resumed = data<Booking>(await pause('resume'));
    expect([resumed.status, resumed.serving.pauseCauses]).toEqual(['LIVE', []]);
    expect(reasonOf(await pause('resume'))).toBe('NOT_PAUSED_BY_STAFF');
  });

  it('day close: ≥ 12 h stopped → that day credited to the wallet; last day → COMPLETED; settle freezes results and raises an under-delivery credit; make-good instead', async () => {
    const b = await live();
    await call(app, 'POST', `/admin/ads/bookings/${b.id}/pause`, {
      user: adOps,
      key: KEY(),
      payload: { reason: 'Placement fault on our side' },
    });
    // Test-only: the pause started at 00:01 IST today (the replay reads event times).
    await db().$executeRaw`
      UPDATE "ad_booking_events" SET "at" = ${new Date(`${today}T00:01:00+05:30`)}
      WHERE "bookingId" = ${b.id}::uuid AND "action" = 'SERVING_PAUSED'`;
    const cashBefore = (await wallet()).cashPaise;
    const life = app.diContainer.resolve('bookingsLifecycle');
    await life.dayClose(today);
    await life.dayClose(today); // a second run changes nothing
    const closed = await detail(b.id);
    expect(closed.slotDays?.find((d) => d.day === today)).toMatchObject({
      credited: true,
      downMinutes: 1439,
    });
    const credit = (await wallet()).cashPaise - cashBefore;
    expect(credit).toBeGreaterThan(0);
    expect(credit).toBeLessThan(b.money.totalPaise);
    expect(closed.documents?.filter((d) => d.kind === 'CREDIT_NOTE')).toHaveLength(1);

    await call(app, 'POST', `/admin/ads/bookings/${b.id}/resume`, {
      user: adOps,
      key: KEY(),
      payload: { reason: 'Placement fixed' },
    });
    await life.dayClose(day(1));
    expect((await detail(b.id)).status).toBe('COMPLETED');
    // Test-only: 10 h of the last day were stopped by FarmX (under 12 h, so not credited that day).
    await db().$executeRaw`
      UPDATE "ad_booking_days" SET "downMinutes" = '{"total":600,"platform":600,"byCause":{"ADMIN":600}}'::jsonb
      WHERE "bookingId" = ${b.id}::uuid AND "day" = ${day(1)}::date`;

    // Test-only: the last day was 9 days ago, so the 7-day replay window is over.
    await db()
      .$executeRaw`UPDATE "ad_bookings" SET "endDate" = ${day(-9)}::date WHERE "id" = ${b.id}::uuid`;
    await life.settle(b.id);
    await life.settle(b.id);
    expect((await detail(b.id)).serving.resultsFinalAt).not.toBeNull();
    const list = await call(app, 'GET', `/admin/ads/adjustments?bookingId=${b.id}&limit=10`, {
      user: finance,
    });
    const raised =
      data<{ id: string; kind: string; source: string; target: string; amount: string }[]>(list);
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ kind: 'CREDIT', source: 'UNDER_DELIVERY', target: 'WALLET' });

    const full = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/make-good`, {
      user: vendor,
      key: KEY(),
      payload: { days: [day(30), day(31), day(32)] },
    });
    expect(full.statusCode).toBe(422); // at most the booking's 2 days
    const chosen = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/make-good`, {
      user: vendor,
      key: KEY(),
      payload: { days: [day(30), day(31)] },
    });
    expect(chosen.statusCode, chosen.body).toBe(200);
    const mg = data<{ id: string; kind: string; version: number }>(chosen);
    expect(mg.kind).toBe('MAKE_GOOD');
    const approved = await call(app, 'POST', `/admin/ads/adjustments/${mg.id}/approve`, {
      user: finance,
      key: KEY(),
      payload: { expectedVersion: mg.version },
    });
    expect(approved.statusCode, approved.body).toBe(200);
    const linked = await db().adBooking.findFirst({ where: { makeGoodOf: b.id } });
    expect([linked?.status, linked?.totalPaise]).toEqual(['SCHEDULED', 0n]);
  });

  it('attribution: last tap within 7 days, a sales-call lead first wins, cancellation reverses', async () => {
    const b = await live();
    const user = farmer(b.audience.seatMandals[0] ?? '');
    const ad = await servedTo(user, b.id);
    await call(app, 'POST', '/ads/events', {
      user,
      payload: {
        events: [
          {
            eventId: randomUUID(),
            serveToken: ad?.serveToken,
            type: 'CLICK',
            at: new Date().toISOString(),
          },
        ],
      },
    });
    const order = (id: string): InternalOrder => ({
      id,
      orderNo: `ORD-${id.slice(0, 6)}`,
      userId: user,
      farmId: randomUUID(),
      status: 'CONFIRMED',
      createdAt: new Date(Date.now() + 60_000).toISOString(),
      lines: [{ variantId, qty: 4, lineTotal: '1680.00' }],
    });
    const tracking = app.diContainer.resolve('trackingService');
    const o1 = randomUUID();
    orders.set(o1, order(o1));
    await tracking.attributeOrder(o1);
    await tracking.attributeOrder(o1);
    const a1 = await db().adAttribution.findMany({ where: { orderId: o1 } });
    expect(a1.map((a) => [a.kind, a.bookingId, a.amountPaise])).toEqual([['AD', b.id, 168000n]]);
    const snapshots = async (orderId: string) =>
      (
        await db().$queryRaw<{ lines: unknown }[]>`
        SELECT "payload"->'data'->'lines' AS "lines" FROM "outbox_events"
        WHERE "type" = 'ads.attribution_changed.v1' AND "payload"->'data'->>'orderId' = ${orderId}
        ORDER BY "createdAt", "id"`
      ).map((r) => r.lines);
    // The second run adds nothing, so one snapshot only.
    expect(await snapshots(o1)).toEqual([[{ variantId, kind: 'AD', quantity: 4, reversed: false }]]);

    await handle('order.cancelled.v1', {
      orderId: o1,
      orderNo: 'x',
      reservationId: null,
      scope: 'PARTIAL',
      lines: [{ variantId, qty: 1 }],
      reasonCode: 'CUSTOMER',
    });
    const part = await db().adAttribution.findFirst({ where: { orderId: o1 } });
    expect([part?.quantity, part?.amountPaise, part?.reversedAt]).toEqual([3, 126000n, null]);
    expect((await snapshots(o1)).at(-1)).toEqual([{ variantId, kind: 'AD', quantity: 3, reversed: false }]);

    await handle('call.booking_created.v1', {
      bookingId: randomUUID(),
      userId: user,
      productId,
      createdAt: new Date().toISOString(),
    });
    const o2 = randomUUID();
    orders.set(o2, order(o2));
    await tracking.attributeOrder(o2);
    const a2 = await db().adAttribution.findFirst({ where: { orderId: o2 } });
    expect([a2?.kind, a2?.bookingId]).toEqual(['LEAD', b.id]);
    await handle('order.rejected.v1', {
      orderId: o2,
      orderNo: 'x',
      reservationId: null,
      scope: 'FULL',
      lines: [],
      reasonCode: 'STOCK',
    });
    expect(
      (await db().adAttribution.findFirst({ where: { orderId: o2 } }))?.reversedAt,
    ).not.toBeNull();
    expect(await snapshots(o2)).toEqual([
      [{ variantId, kind: 'LEAD', quantity: 4, reversed: false }],
      [{ variantId, kind: 'LEAD', quantity: 4, reversed: true }],
    ]);
    // Launch backfill: one more snapshot per attributed order.
    expect(await tracking.republishAttributions()).toBeGreaterThanOrEqual(2);
    expect((await snapshots(o1)).length).toBe(3);

    await handle('user.deleted.v1', { userId: user, deletedByUserId: null });
    expect(await db().adFarmReachDaily.count({ where: { userId: user } })).toBe(0);
  });

  it('cancel: 90 % from 7 days out, credit note, seats free; refund quote says so first', async () => {
    const b = await scheduled();
    const quote = data<{ tier: string; percent: number; refund: string }>(
      await call(app, 'GET', `/vendor/ads/bookings/${b.id}/refund-quote`, { user: vendor }),
    );
    expect(quote).toMatchObject({ tier: 'EARLY', percent: 90 });
    const before = (await wallet()).cashPaise;
    const noKey = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/cancel`, { user: vendor });
    expect(noKey.statusCode).toBe(422);
    const res = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/cancel`, {
      user: vendor,
      key: KEY(),
    });
    expect(data<Booking>(res).status).toBe('CANCELLED');
    expect((await wallet()).cashPaise - before).toBe(Math.round(Number(quote.refund) * 100));
    const again = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/cancel`, {
      user: vendor,
      key: KEY(),
    });
    expect(reasonOf(again)).toBe('NOT_CANCELLABLE');
  });

  it('date change: once, ≥ 7 days out; new invoice; the second change is refused', async () => {
    const b = await scheduled();
    const res = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/change-dates`, {
      user: vendor,
      key: KEY(),
      payload: { days: [day(21), day(22)] },
    });
    expect(res.statusCode, res.body).toBe(200);
    const after = await detail(b.id);
    expect(after.invoiceId).not.toBe(b.invoiceId);
    expect(after.slotDays?.map((d) => d.day)).toEqual([day(21), day(22)]);
    const twice = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/change-dates`, {
      user: vendor,
      key: KEY(),
      payload: { days: [day(23), day(24)] },
    });
    expect(reasonOf(twice)).toBe('DATE_CHANGE_USED');
  });

  it('cancel and auto-release at once: one end state, refunded once', async () => {
    const b = await scheduled(false);
    await db()
      .$executeRaw`UPDATE "ad_bookings" SET "startDate" = ${day(1)}::date WHERE "id" = ${b.id}::uuid`;
    const quote = data<{ refund: string }>(
      await call(app, 'GET', `/vendor/ads/bookings/${b.id}/refund-quote`, { user: vendor }),
    );
    const before = (await wallet()).cashPaise;
    const [cancelled] = await Promise.all([
      call(app, 'POST', `/vendor/ads/bookings/${b.id}/cancel`, { user: vendor, key: KEY() }),
      app.diContainer.resolve('bookingsLifecycle').autoRelease(b.id),
    ]);
    const status = (await detail(b.id)).status;
    const back = (await wallet()).cashPaise - before;
    if (cancelled.statusCode === 200) {
      expect(status).toBe('CANCELLED');
      expect(back).toBe(Math.round(Number(quote.refund) * 100));
    } else {
      expect([status, reasonOf(cancelled)]).toEqual(['RELEASED', 'NOT_CANCELLABLE']);
      expect(back).toBe(b.money.totalPaise);
    }
  });

  it('auto-release: still in review 24 h before the start → RELEASED, full refund to the wallet', async () => {
    const b = await scheduled(false);
    expect(b.status).toBe('PENDING_AUTHORIZATION');
    const life = app.diContainer.resolve('bookingsLifecycle');
    await life.autoRelease(b.id);
    expect((await detail(b.id)).status).toBe('PENDING_AUTHORIZATION'); // too early: no-op
    await db()
      .$executeRaw`UPDATE "ad_bookings" SET "startDate" = ${day(1)}::date WHERE "id" = ${b.id}::uuid`;
    const before = (await wallet()).cashPaise;
    await life.autoRelease(b.id);
    expect((await detail(b.id)).status).toBe('RELEASED');
    expect((await wallet()).cashPaise - before).toBe(b.money.totalPaise);
  });
});
