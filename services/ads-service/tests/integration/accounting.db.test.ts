import { randomUUID } from 'node:crypto';

import { adsKeys } from '@farmx/infra/redis';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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
  variantId,
} from './fixtures.js';
import { DB_URL, SERVICE_TOKEN, buildTestApp, call, data, staff, vendorUser } from './harness.js';

interface Wallet {
  cash: string;
  bonus: string;
  taxPaid: string;
}
type Row = Record<string, unknown> & { id: string };

/** GST at the top-up and what accounting-service reads (D-84). */
describe.skipIf(DB_URL === undefined)('ads money in the books (Postgres)', () => {
  let app: FastifyInstance;
  const adOps = staff('ads.view', 'ads.configure', 'ads.adjust');
  const finance = staff('ads.view', 'ads.adjust_approve');
  const vendorId = randomUUID();
  const today = istDay();
  let advertiserId: string;
  let vendor: string;

  const db = () => app.diContainer.resolve('db');
  const wallet = async () =>
    data<Wallet>(await call(app, 'GET', '/vendor/ads/wallet', { user: vendor }));

  /** The rate card in force, with or without GST at the top-up. */
  const gstOnTopUp = async (on: boolean) => {
    const redis = app.diContainer.resolve('redis');
    await redis.del(adsKeys.rateCard());
    const card = await app.diContainer.resolve('placementsService').cardInForce();
    if (card === null) throw new Error('no rate card in force');
    await redis.set(
      adsKeys.rateCard(),
      JSON.stringify({ day: today, card: { ...card, config: { ...card.config, gstOnTopUp: on } } }),
    );
  };

  const topUp = async (amount: string) => {
    const started = data<{ id: string; gst: string }>(
      await call(app, 'POST', '/vendor/ads/wallet/topups', {
        user: vendor,
        key: KEY(),
        payload: { amount },
      }),
    );
    await call(app, 'POST', `/vendor/ads/wallet/topups/${started.id}/verify`, {
      user: vendor,
      key: KEY(),
      payload: SIGNED,
    });
    return started;
  };

  /** A held one-day booking whose fare is exactly ₹4,000, `ahead` days from now. */
  const held = async (ahead: number) => {
    const day = addDays(today, ahead);
    const b = data<{ id: string; version: number }>(
      await call(app, 'POST', '/vendor/ads/bookings', {
        user: vendor,
        key: KEY(),
        payload: {
          campaignName: 'IT books',
          objective: 'PRODUCT_PROMOTION',
          productId,
          variantId,
        },
      }),
    );
    await call(app, 'PATCH', `/vendor/ads/bookings/${b.id}`, {
      user: vendor,
      key: KEY(),
      payload: {
        expectedVersion: b.version,
        audience: { mandalKeys: [mandal(`books-${b.id.slice(-6)}`)] },
        placementCode: 'P4_FEED_CARD',
        days: [day],
        creativeId: await readyCreative(app, vendor),
      },
    });
    const res = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/hold`, {
      user: vendor,
      key: KEY(),
    });
    expect(res.statusCode).toBe(200);
    await db().$executeRaw`
      UPDATE "ad_booking_days" SET "farePaise" = 400000, "discountPaise" = 0 WHERE "bookingId" = ${b.id}::uuid`;
    return b.id;
  };
  const pay = async (id: string, method: 'WALLET' | 'RAZORPAY' = 'WALLET') => {
    const res = await call(app, 'POST', `/vendor/ads/bookings/${id}/pay`, {
      user: vendor,
      key: KEY(),
      payload: { method },
    });
    expect(res.statusCode).toBe(200);
  };
  /** Test-only: the booking runs today, and the day ends. */
  const runToday = async (id: string) => {
    await db()
      .$executeRaw`UPDATE "ad_booking_days" SET "day" = ${today}::date WHERE "bookingId" = ${id}::uuid`;
    await db().$executeRaw`
      UPDATE "ad_bookings" SET "status" = 'LIVE', "days" = ARRAY[${today}::date], "startDate" = ${today}::date,
        "endDate" = ${today}::date WHERE "id" = ${id}::uuid`;
    await app.diContainer.resolve('bookingsLifecycle').dayClose(today);
  };

  const raise = async (payload: object) =>
    data<{ id: string; version: number }>(
      await call(app, 'POST', '/admin/ads/adjustments', { user: adOps, key: KEY(), payload }),
    );
  const step = async (id: string, path: string, payload: object) => {
    const res = await call(app, 'POST', `/admin/ads/adjustments/${id}/${path}`, {
      user: finance,
      key: KEY(),
      payload,
    });
    expect(res.statusCode).toBe(200);
    return data<{ status: string; taxPaid: string }>(res);
  };

  const internal = async (path: string) => {
    const res = await app.inject({
      method: 'GET',
      url: `/internal/ads/accounting/${path}`,
      headers: { 'x-internal-token': SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(200);
    return data<{ items: Row[]; nextCursor: string | null }>(res);
  };
  /** Everything of this advertiser in a feed, read in small pages. */
  const feed = async (name: string) => {
    const rows = new Map<string, Row>();
    let after = `${new Date(Date.now() - 600_000).toISOString()}_${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`;
    for (;;) {
      const page = await internal(`${name}?limit=3&after=${after}`);
      for (const r of page.items) if (r.advertiserId === advertiserId) rows.set(r.id, r);
      if (page.nextCursor === null || page.items.length < 3) return [...rows.values()];
      after = page.nextCursor;
    }
  };

  beforeAll(async () => {
    app = await buildTestApp(fakes);
    const created = await call(app, 'POST', '/admin/ads/advertisers', {
      user: adOps,
      payload: {
        name: `IT books ${vendorId.slice(0, 8)}`,
        legalName: 'IT Books Private Limited',
        stateCode: 'AP',
        billingAddress: {
          line1: 'Plot 7',
          city: 'Eluru',
          pinCode: '534001',
          state: 'Andhra Pradesh',
        },
        licences: [],
        brandIds: [brandId],
      },
    });
    advertiserId = data<{ id: string }>(created).id;
    await db().adAdvertiser.update({ where: { id: advertiserId }, data: { vendorId } });
    vendor = vendorUser({ [vendorId]: ['vendor_ads.view', 'vendor_ads.manage'] });
  });
  afterAll(async () => {
    await app.close();
  });

  it('GST at the top-up: 11,800 in, 4,000 of ads, 7,080 back, and no GST twice', async () => {
    await gstOnTopUp(true);
    expect((await topUp('11800.00')).gst).toBe('1800.00');
    expect(await wallet()).toMatchObject({ cash: '11800.00', taxPaid: '1800.00' });

    const id = await held(30);
    await pay(id);
    expect(await wallet()).toMatchObject({ cash: '7080.00', taxPaid: '1080.00' });
    await runToday(id);

    const refund = await raise({
      kind: 'WALLET_REFUND',
      advertiserId,
      amount: '7080.00',
      reason: 'Unused money',
    });
    expect((await step(refund.id, 'approve', { expectedVersion: 0 })).taxPaid).toBe('1080.00');
    expect(await wallet()).toMatchObject({ cash: '0.00', taxPaid: '0.00' });
    await step(refund.id, 'cancel', { expectedVersion: 1, reason: 'Wrong account' });
    expect(await wallet()).toMatchObject({ cash: '7080.00', taxPaid: '1080.00' });

    const again = await raise({
      kind: 'WALLET_REFUND',
      advertiserId,
      amount: '7080.00',
      reason: 'Unused money',
    });
    await step(again.id, 'approve', { expectedVersion: 0 });
    expect((await feed('payouts')).length).toBe(0);
    expect(
      (await internal(`wallets?limit=500&after=${advertiserId.slice(0, -4)}0000`)).items,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ advertiserId, vendorId, cashPaise: 0, payoutsPaise: 600_000 }),
      ]),
    );
    await step(again.id, 'mark-paid', { expectedVersion: 1, utr: 'HDFC26122412345' });

    const documents = await feed('invoices');
    expect(documents).toMatchObject([
      { kind: 'RECEIPT_VOUCHER', totalPaise: 1_180_000, cgstPaise: 90_000, sgstPaise: 90_000 },
      { kind: 'INVOICE', totalPaise: 472_000, taxablePaise: 400_000, advanceTaxPaise: 72_000 },
      { kind: 'REFUND_VOUCHER', totalPaise: 708_000, taxablePaise: 600_000, cgstPaise: 54_000 },
    ]);
    expect(documents.map((d) => (d.number as string).slice(0, 4))).toEqual([
      'ADR/',
      'ADV/',
      'ADF/',
    ]);
    expect(await feed('payments')).toMatchObject([
      { kind: 'TOPUP', amountPaise: 1_180_000, vendorId },
    ]);
    expect(await feed('payouts')).toMatchObject([
      { amountPaise: 708_000, taxPaise: 108_000, utr: 'HDFC26122412345' },
    ]);
    expect(await feed('bookings')).toMatchObject([
      { days: [{ day: today, paise: 400_000 }], restPaise: 0, vendorId },
    ]);

    const pdf = await call(app, 'GET', `/admin/ads/invoices/${documents[0]?.id ?? ''}/pdf`, {
      user: adOps,
    });
    expect([pdf.statusCode, pdf.rawPayload.subarray(0, 4).toString()]).toEqual([200, '%PDF']);
    const register = await call(
      app,
      'GET',
      `/admin/ads/invoices?from=${addDays(today, -1)}&to=${addDays(today, 2)}&kind=REFUND_VOUCHER&advertiserId=${advertiserId}`,
      { user: adOps },
    );
    expect(data<Row[]>(register)).toMatchObject([{ total: '7080.00', bookingId: null }]);
  });

  it('a credit after the end keeps the GST paid; a cancelled booking leaves what was kept', async () => {
    await gstOnTopUp(true);
    await topUp('11800.00');
    const ran = await held(31);
    await pay(ran);
    await runToday(ran);
    const credit = await raise({
      kind: 'CREDIT',
      bookingId: ran,
      target: 'WALLET',
      amount: '1180.00',
      reason: 'Banner broken',
    });
    await step(credit.id, 'approve', { expectedVersion: 0 });
    expect(await wallet()).toMatchObject({ cash: '8260.00', taxPaid: '1260.00' });

    // 2 to 6 days before the start: half is kept.
    const dropped = await held(4);
    await pay(dropped);
    const cancelled = await call(app, 'POST', `/vendor/ads/bookings/${dropped}/cancel`, {
      user: vendor,
      key: KEY(),
    });
    expect(cancelled.statusCode).toBe(200);

    const notes = (await feed('invoices')).filter((d) => d.kind === 'CREDIT_NOTE');
    expect(notes).toMatchObject([
      { bookingId: ran, totalPaise: 118_000, advanceTaxPaise: 18_000, afterEnd: true },
      { bookingId: dropped, taxablePaise: 200_000, advanceTaxPaise: 36_000, afterEnd: false },
    ]);
    const bookings = await feed('bookings');
    expect(bookings.find((b) => b.id === ran)).toMatchObject({ restPaise: 0 });
    expect(bookings.find((b) => b.id === dropped)).toMatchObject({ days: [], restPaise: 200_000 });
  });

  it('the bonus waits until the paid money is used up; a card payment uses it only then', async () => {
    await gstOnTopUp(false);
    const left = Number((await wallet()).cash);
    await app.diContainer.resolve('runInTransaction')((tx) =>
      app.diContainer.resolve('walletService').post(tx, advertiserId, [
        {
          bucket: 'BONUS',
          kind: 'BONUS',
          amountPaise: 1_000_000n,
          entryKey: `it-bonus:${advertiserId}`,
          paymentId: randomUUID(),
          createdBy: null,
        },
      ]),
    );
    const byCard = await held(33);
    await pay(byCard, 'RAZORPAY');
    expect(await wallet()).toMatchObject({ bonus: '10000.00' });

    const review = async (id: string) =>
      data<{
        money: { total: string; bonusUsed: string };
        byCard: { total: string; bonusUsed: string };
        payFromWallet: { possible: boolean };
      }>(await call(app, 'GET', `/vendor/ads/bookings/${id}/review`, { user: vendor }));
    const first = await held(34);
    expect(left).toBeGreaterThan(4_720);
    expect((await review(first)).money).toMatchObject({ total: '4720.00', bonusUsed: '0.00' });
    await pay(first);
    const rest = Number((await wallet()).cash);
    expect(rest).toBeCloseTo(left - 4_720, 2);

    const second = await held(35);
    const seen = await review(second);
    expect(seen.payFromWallet.possible).toBe(true);
    expect(seen.byCard).toMatchObject({ total: '4720.00', bonusUsed: '0.00' });
    if (rest < 4_720) expect(Number(seen.money.total)).toBeGreaterThan(rest - 2);
    await pay(second);
    expect(Number((await wallet()).bonus)).toBe(10_000 - Number(seen.money.bonusUsed));
  });
});
