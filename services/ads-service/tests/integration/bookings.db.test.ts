import { istToday } from '@farmx/common/stats';
import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { istDay } from '../../src/adapters/clock.js';
import {
  KEY,
  SIGNED,
  addDays,
  brandId,
  fakes,
  gateway,
  mandal,
  productId,
  readyCreative,
  run,
  variantId,
} from './fixtures.js';
import { DB_URL, buildTestApp, call, data, reasonOf, staff, vendorUser } from './harness.js';

interface Booking {
  id: string;
  status: string;
  version: number;
  paidVia: string | null;
  money: { total: string; totalPaise: number; bonusUsed: string; refunded: string };
}
interface Detail extends Booking {
  documents: { kind: string; number: string; total: string }[];
  payments: { id: string; status: string; failureCode: string | null }[];
  refunds: { id: string; status: string; reason: string; amount: string }[];
}
interface Wallet {
  cash: string;
  cashPaise: number;
  bonus: string;
  bonusPaise: number;
  closed: boolean;
}
interface Adjustment {
  id: string;
  adjustmentNo: string;
  status: string;
  version: number;
}

describe.skipIf(DB_URL === undefined)('ads bookings and money (Postgres)', () => {
  let app: FastifyInstance;
  const adOps = staff('ads.view', 'ads.configure', 'ads.adjust');
  const finance = staff('ads.view', 'ads.adjust_approve');
  const finance2 = staff('ads.view', 'ads.adjust_approve');
  const both = staff('ads.view', 'ads.adjust', 'ads.adjust_approve');
  let advertiserId: string;
  let vendor: string;
  const day = (n: number) => addDays(istDay(), n);
  let paidByWallet: Detail;
  let lateRefundId: string;

  const newAdvertiser = async (tag: string) => {
    const res = await call(app, 'POST', '/admin/ads/advertisers', {
      user: adOps,
      payload: {
        name: `IT ${run} ${tag}`,
        legalName: `IT Advertiser ${run} ${tag} Private Limited`,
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
    expect(res.statusCode).toBe(201);
    const id = data<{ id: string }>(res).id;
    return { id, user: vendorUser({ [id]: ['vendor_ads.view', 'vendor_ads.manage'] }) };
  };

  const wallet = async (user = vendor) =>
    data<Wallet>(await call(app, 'GET', '/vendor/ads/wallet', { user }));

  const topUp = async (user: string, amount: string) => {
    const started = await call(app, 'POST', '/vendor/ads/wallet/topups', {
      user,
      key: KEY(),
      payload: { amount },
    });
    expect(started.statusCode).toBe(201);
    const id = data<{ id: string }>(started).id;
    const verified = await call(app, 'POST', `/vendor/ads/wallet/topups/${id}/verify`, {
      user,
      key: KEY(),
      payload: SIGNED,
    });
    expect(data<{ status: string }>(verified).status).toBe('CAPTURED');
  };

  /** A ready draft: product promotion, the given mandals, placement and days. */
  const draft = async (placementCode: string, mandals: string[], days: string[]) => {
    const created = await call(app, 'POST', '/vendor/ads/bookings', {
      user: vendor,
      key: KEY(),
      payload: { campaignName: `IT ${run}`, objective: 'PRODUCT_PROMOTION', productId, variantId },
    });
    expect(created.statusCode).toBe(201);
    const b = data<Booking>(created);
    const patched = await call(app, 'PATCH', `/vendor/ads/bookings/${b.id}`, {
      user: vendor,
      key: KEY(),
      payload: {
        expectedVersion: b.version,
        audience: { mandalKeys: mandals },
        placementCode,
        days,
        creativeId: await readyCreative(app, vendor),
      },
    });
    expect(patched.statusCode).toBe(200);
    return data<Booking>(patched);
  };

  const hold = (id: string) =>
    call(app, 'POST', `/vendor/ads/bookings/${id}/hold`, { user: vendor, key: KEY() });

  const payRazorpay = async (id: string) => {
    const res = await call(app, 'POST', `/vendor/ads/bookings/${id}/pay`, {
      user: vendor,
      key: KEY(),
      payload: { method: 'RAZORPAY' },
    });
    expect(res.statusCode).toBe(200);
    return data<{ checkout: { adPaymentId: string; paymentId: string } }>(res).checkout;
  };

  const detail = async (id: string) =>
    data<Detail>(await call(app, 'GET', `/admin/ads/bookings/${id}`, { user: adOps }));

  /** The hold ran out and the payment failed for good: seats back, draft kept. */
  const expire = async (bookingId: string, adPaymentId: string) => {
    await app.diContainer.resolve('db')
      .$executeRaw`UPDATE "ad_bookings" SET "holdExpiresAt" = ${new Date(Date.now() - 60_000)} WHERE "id" = ${bookingId}::uuid`;
    await app.diContainer.resolve('runInTransaction')((tx) =>
      app.diContainer.resolve('paymentsService').onFailed(tx, adPaymentId, 'EXPIRED'),
    );
  };

  const capture = (adPaymentId: string, gatewayPaymentId: string) =>
    app.diContainer.resolve('runInTransaction')((tx) =>
      app.diContainer
        .resolve('paymentsService')
        .onCaptured(
          tx,
          adPaymentId,
          gateway.get(gatewayPaymentId) ?? 0,
          gatewayPaymentId,
          'it-late',
        ),
    );

  beforeAll(async () => {
    app = await buildTestApp(fakes);
    ({ id: advertiserId, user: vendor } = await newAdvertiser('main'));
  });

  afterAll(async () => {
    await app.close();
  });

  it('top-up ₹1,00,000: cash + 5 % bonus; money writes need an Idempotency-Key', async () => {
    const noKey = await call(app, 'POST', '/vendor/ads/wallet/topups', {
      user: vendor,
      payload: { amount: '100000.00' },
    });
    expect(noKey.statusCode).toBe(422);
    await topUp(vendor, '100000.00');
    expect(await wallet()).toMatchObject({ cash: '100000.00', bonus: '5000.00', closed: false });
  });

  it('ten drafts race for one P5 seat: exactly one holds it, the rest get SEATS_TAKEN', async () => {
    const days = [day(40), day(41)];
    const drafts = await Promise.all(
      Array.from({ length: 10 }, () => draft('P5_INTERSTITIAL', [mandal('race')], days)),
    );
    const results = await Promise.all(drafts.map((b) => hold(b.id)));
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(results.filter((r) => reasonOf(r) === 'SEATS_TAKEN')).toHaveLength(9);
  });

  it('wallet pay: one of two concurrent pays wins; invoice, seats sold, wallet debited', async () => {
    // P1, 2 mandals, 5 days: more than the ₹5,000 bonus, so GST and cash are not zero.
    const b = await draft(
      'P1_HOME_HERO',
      [mandal('w1'), mandal('w2')],
      [day(30), day(31), day(32), day(33), day(34)],
    );
    expect((await hold(b.id)).statusCode).toBe(200);
    const before = await wallet();
    const pay = () =>
      call(app, 'POST', `/vendor/ads/bookings/${b.id}/pay`, {
        user: vendor,
        key: KEY(),
        payload: { method: 'WALLET' },
      });
    const [a, c] = await Promise.all([pay(), pay()]);
    expect([a.statusCode, c.statusCode].sort()).toEqual([200, 409]);
    const paid = await detail(b.id);
    expect(paid).toMatchObject({ status: 'PENDING_AUTHORIZATION', paidVia: 'WALLET' });
    expect(paid.documents).toHaveLength(1);
    expect(paid.documents[0]?.number).toMatch(/^ADV\/\d{4}-\d{2}\/\d{6}$/);
    const after = await wallet();
    expect(before.cashPaise - after.cashPaise).toBe(paid.money.totalPaise);
    expect(after.bonusPaise).toBe(0);
    expect(paid.money.totalPaise).toBeGreaterThan(0);
    paidByWallet = paid;
  });

  it('Razorpay: edit and delete are refused while the payment is open; verify books it', async () => {
    const b = await draft('P4_FEED_CARD', [mandal('r1')], [day(33)]);
    expect((await hold(b.id)).statusCode).toBe(200);
    await payRazorpay(b.id);
    const current = await detail(b.id);
    const edit = await call(app, 'PATCH', `/vendor/ads/bookings/${b.id}`, {
      user: vendor,
      key: KEY(),
      payload: { expectedVersion: current.version, days: [day(34)] },
    });
    expect([edit.statusCode, reasonOf(edit)]).toEqual([409, 'PAYMENT_IN_PROGRESS']);
    const del = await call(app, 'DELETE', `/vendor/ads/bookings/${b.id}`, {
      user: vendor,
      key: KEY(),
    });
    expect([del.statusCode, reasonOf(del)]).toEqual([409, 'PAYMENT_IN_PROGRESS']);
    const verified = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/pay/verify`, {
      user: vendor,
      key: KEY(),
      payload: SIGNED,
    });
    expect(data<Booking>(verified)).toMatchObject({
      status: 'PENDING_AUTHORIZATION',
      paidVia: 'RAZORPAY',
    });
  });

  it('late capture: the same seats if still free, else 100 % back to the card', async () => {
    const days = [day(50)];
    const kept = await draft('P5_INTERSTITIAL', [mandal('late-a')], days);
    expect((await hold(kept.id)).statusCode).toBe(200);
    const p1 = await payRazorpay(kept.id);
    await expire(kept.id, p1.adPaymentId);
    expect((await detail(kept.id)).status).toBe('DRAFT');
    await capture(p1.adPaymentId, p1.paymentId);
    expect(await detail(kept.id)).toMatchObject({
      status: 'PENDING_AUTHORIZATION',
      paidVia: 'RAZORPAY',
    });

    const lost = await draft('P5_INTERSTITIAL', [mandal('late-b')], days);
    expect((await hold(lost.id)).statusCode).toBe(200);
    const p2 = await payRazorpay(lost.id);
    await expire(lost.id, p2.adPaymentId);
    const rival = await draft('P5_INTERSTITIAL', [mandal('late-b')], days);
    expect((await hold(rival.id)).statusCode).toBe(200);
    await capture(p2.adPaymentId, p2.paymentId);
    const after = await detail(lost.id);
    expect(after.status).toBe('DRAFT');
    expect(after.payments.find((p) => p.id === p2.adPaymentId)).toMatchObject({
      status: 'RETURNED',
      failureCode: 'SEATS_TAKEN',
    });
    expect(after.refunds).toEqual([
      expect.objectContaining({ status: 'REQUESTED', reason: 'SEATS_TAKEN' }),
    ]);
    lateRefundId = after.refunds[0]?.id ?? '';
  });

  it('a refund the gateway refuses is closed there, then paid into wallet cash', async () => {
    const before = await wallet();
    const refunded = await app.diContainer.resolve('db').adSourceRefund.findUniqueOrThrow({
      where: { id: lateRefundId },
    });
    await app.diContainer.resolve('runInTransaction')((tx) =>
      app.diContainer.resolve('paymentsService').onRefunded(tx, {
        refundId: randomUUID(),
        sourceRef: `ads:${lateRefundId}`,
        paymentId: randomUUID(),
        referenceType: 'AD_BOOKING',
        referenceId: refunded.paymentId,
        amountPaise: Number(refunded.amountPaise),
        status: 'FAILED',
        arn: null,
        reason: 'card closed',
      }),
    );
    await app.diContainer.resolve('paymentsService').refundFallback(lateRefundId);
    await app.diContainer.resolve('paymentsService').refundFallback(lateRefundId);
    expect((await wallet()).cashPaise - before.cashPaise).toBe(Number(refunded.amountPaise));
    const row = await app.diContainer.resolve('db').adSourceRefund.findUniqueOrThrow({
      where: { id: lateRefundId },
    });
    expect(row.status).toBe('WALLET_CREDITED');
  });

  it('manual credit: two people, a credit note for exactly the amount, cash to the wallet', async () => {
    const raise = (user: string, payload: object) =>
      call(app, 'POST', '/admin/ads/adjustments', { user, key: KEY(), payload });
    const credit = {
      kind: 'CREDIT',
      bookingId: paidByWallet.id,
      target: 'WALLET',
      reason: 'Banner broken half a day',
    };

    const tooMuch = await raise(adOps, { ...credit, amount: '99999999.00' });
    expect([tooMuch.statusCode, reasonOf(tooMuch)]).toEqual([409, 'OVER_CREDIT']);
    const toCard = await raise(adOps, { ...credit, target: 'SOURCE', amount: '100.00' });
    expect([toCard.statusCode, reasonOf(toCard)]).toEqual([409, 'NO_SOURCE_PAYMENT']);

    const raised = await raise(both, { ...credit, amount: '118.00' });
    expect(raised.statusCode).toBe(201);
    const adj = data<Adjustment>(raised);
    expect(adj).toMatchObject({ status: 'PENDING_APPROVAL' });
    expect(adj.adjustmentNo).toMatch(/^ADJ-\d{2}-\d{4}$/);
    const approve = (user: string) =>
      call(app, 'POST', `/admin/ads/adjustments/${adj.id}/approve`, {
        user,
        key: KEY(),
        payload: { expectedVersion: 0 },
      });
    const self = await approve(both);
    expect([self.statusCode, reasonOf(self)]).toEqual([403, 'SAME_PERSON']);
    expect((await approve(adOps)).statusCode).toBe(403);

    const before = await wallet();
    expect(data<Adjustment>(await approve(finance)).status).toBe('APPROVED');
    expect((await wallet()).cashPaise - before.cashPaise).toBe(11_800);
    const after = await detail(paidByWallet.id);
    expect(after.money.refunded).toBe('118.00');
    expect(after.documents.find((d) => d.kind === 'CREDIT_NOTE')).toMatchObject({
      total: '118.00',
    });
    expect((await approve(finance2)).statusCode).toBe(409);
  });

  it('approve and reject at once: exactly one decision', async () => {
    const raised = await call(app, 'POST', '/admin/ads/adjustments', {
      user: adOps,
      key: KEY(),
      payload: {
        kind: 'CREDIT',
        bookingId: paidByWallet.id,
        target: 'WALLET',
        amount: '59.00',
        reason: 'Race test',
      },
    });
    const id = data<Adjustment>(raised).id;
    const [a, r] = await Promise.all([
      call(app, 'POST', `/admin/ads/adjustments/${id}/approve`, {
        user: finance,
        key: KEY(),
        payload: { expectedVersion: 0 },
      }),
      call(app, 'POST', `/admin/ads/adjustments/${id}/reject`, {
        user: finance2,
        key: KEY(),
        payload: { expectedVersion: 0, note: 'Not needed' },
      }),
    ]);
    expect([a.statusCode, r.statusCode].sort()).toEqual([200, 409]);
    const today = istToday();
    const sla = data<{ inSla: number }>(
      await call(app, 'GET', `/admin/ads/adjustments/sla?from=${today}&to=${today}`, {
        user: adOps,
      }),
    );
    expect(sla.inSla).toBeGreaterThanOrEqual(1);
  });

  it('pay and hold expiry at once: paid with the seat sold, or a draft with the wallet untouched', async () => {
    const days = [day(60)];
    const b = await draft('P5_INTERSTITIAL', [mandal('px')], days);
    expect((await hold(b.id)).statusCode).toBe(200);
    await app.diContainer.resolve('db')
      .$executeRaw`UPDATE "ad_bookings" SET "holdExpiresAt" = ${new Date(Date.now() + 30)} WHERE "id" = ${b.id}::uuid`;
    const before = await wallet();
    const [paid] = await Promise.all([
      call(app, 'POST', `/vendor/ads/bookings/${b.id}/pay`, {
        user: vendor,
        key: KEY(),
        payload: { method: 'WALLET' },
      }),
      new Promise((r) => setTimeout(r, 30)).then(() =>
        app.diContainer.resolve('bookingsService').expireHold(b.id),
      ),
    ]);
    const after = await detail(b.id);
    const spent = before.cashPaise - (await wallet()).cashPaise;
    const rival = await draft('P5_INTERSTITIAL', [mandal('px')], days);
    const rivalHold = await hold(rival.id);
    if (paid.statusCode === 200) {
      expect(after.status).toBe('PENDING_AUTHORIZATION');
      expect(spent).toBe(after.money.totalPaise);
      expect(reasonOf(rivalHold)).toBe('SEATS_TAKEN');
    } else {
      expect(after.status).toBe('DRAFT');
      expect(spent).toBe(0);
      expect(rivalHold.statusCode).toBe(200);
    }
  });

  it('verify and the webhook capture at once: one capture, one invoice', async () => {
    const b = await draft('P4_FEED_CARD', [mandal('vw')], [day(37)]);
    expect((await hold(b.id)).statusCode).toBe(200);
    const p = await payRazorpay(b.id);
    const [verified] = await Promise.all([
      call(app, 'POST', `/vendor/ads/bookings/${b.id}/pay/verify`, {
        user: vendor,
        key: KEY(),
        payload: SIGNED,
      }),
      capture(p.adPaymentId, p.paymentId),
    ]);
    expect(verified.statusCode).toBeLessThan(500);
    const d = await detail(b.id);
    expect(d.status).toBe('PENDING_AUTHORIZATION');
    expect(d.documents.filter((x) => x.kind === 'INVOICE')).toHaveLength(1);
    expect(d.payments.filter((x) => x.status === 'CAPTURED')).toHaveLength(1);
  });

  it('five pays at once: five invoices with consecutive numbers', async () => {
    const drafts = await Promise.all(
      [1, 2, 3, 4, 5].map((i) => draft('P4_FEED_CARD', [mandal(`gap${String(i)}`)], [day(38)])),
    );
    for (const b of drafts) expect((await hold(b.id)).statusCode).toBe(200);
    const paid = await Promise.all(
      drafts.map((b) =>
        call(app, 'POST', `/vendor/ads/bookings/${b.id}/pay`, {
          user: vendor,
          key: KEY(),
          payload: { method: 'WALLET' },
        }),
      ),
    );
    expect(paid.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    const numbers = (await Promise.all(drafts.map((b) => detail(b.id))))
      .map((d) => Number(d.documents[0]?.number.slice(-6)))
      .sort((x, y) => x - y);
    expect(numbers.map((n) => n - (numbers[0] ?? 0))).toEqual([0, 1, 2, 3, 4]);
  });

  it('two credits approved at once on one invoice never credit more than it', async () => {
    const b = await draft('P1_HOME_HERO', [mandal('cr')], [day(39), day(40)]);
    expect((await hold(b.id)).statusCode).toBe(200);
    await call(app, 'POST', `/vendor/ads/bookings/${b.id}/pay`, {
      user: vendor,
      key: KEY(),
      payload: { method: 'WALLET' },
    });
    const total = (await detail(b.id)).money.totalPaise;
    const amount = Math.floor((total * 0.6) / 100).toFixed(2);
    const ids = await Promise.all(
      [1, 2].map(
        async () =>
          data<Adjustment>(
            await call(app, 'POST', '/admin/ads/adjustments', {
              user: adOps,
              key: KEY(),
              payload: {
                kind: 'CREDIT',
                bookingId: b.id,
                target: 'WALLET',
                amount,
                reason: 'Race',
              },
            }),
          ).id,
      ),
    );
    const decided = await Promise.all(
      ids.map((id, i) =>
        call(app, 'POST', `/admin/ads/adjustments/${id}/approve`, {
          user: i === 0 ? finance : finance2,
          key: KEY(),
          payload: { expectedVersion: 0 },
        }),
      ),
    );
    expect(decided.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(decided.map((r) => reasonOf(r)).filter(Boolean)).toEqual(['OVER_CREDIT']);
    const after = await detail(b.id);
    expect(after.money.refunded).toBe(amount);
  });

  it('closing: refused while money is open; after a paid-out wallet refund, bonus forfeited and closed', async () => {
    const open = await call(app, 'PATCH', `/admin/ads/advertisers/${advertiserId}`, {
      user: adOps,
      payload: { expectedVersion: 0, status: 'CLOSED', reason: 'Leaving the platform' },
    });
    expect([open.statusCode, reasonOf(open)]).toEqual([409, 'OPEN_ITEMS']);

    const other = await newAdvertiser('closing');
    await topUp(other.user, '100000.00');
    const raised = await call(app, 'POST', '/admin/ads/adjustments', {
      user: adOps,
      key: KEY(),
      payload: {
        kind: 'WALLET_REFUND',
        advertiserId: other.id,
        amount: '100000.00',
        reason: 'Leaving',
      },
    });
    const refund = data<Adjustment>(raised);
    const step = (path: string, user: string, payload: object) =>
      call(app, 'POST', `/admin/ads/adjustments/${refund.id}/${path}`, {
        user,
        key: KEY(),
        payload,
      });
    expect((await step('approve', finance, { expectedVersion: 0 })).statusCode).toBe(200);
    expect((await wallet(other.user)).cash).toBe('0.00');

    const close = (version: number) =>
      call(app, 'PATCH', `/admin/ads/advertisers/${other.id}`, {
        user: adOps,
        payload: { expectedVersion: version, status: 'CLOSED', reason: 'Leaving the platform' },
      });
    const unpaid = await close(0);
    expect([unpaid.statusCode, reasonOf(unpaid)]).toEqual([409, 'OPEN_ITEMS']);

    expect(
      (await step('cancel', adOps, { expectedVersion: 1, reason: 'Wrong amount' })).statusCode,
    ).toBe(403);
    expect(
      (await step('cancel', finance, { expectedVersion: 1, reason: 'Wrong amount' })).statusCode,
    ).toBe(200);
    expect((await wallet(other.user)).cash).toBe('100000.00');

    const again = data<Adjustment>(
      await call(app, 'POST', '/admin/ads/adjustments', {
        user: adOps,
        key: KEY(),
        payload: {
          kind: 'WALLET_REFUND',
          advertiserId: other.id,
          amount: '100000.00',
          reason: 'Leaving',
        },
      }),
    );
    const step2 = (path: string, payload: object) =>
      call(app, 'POST', `/admin/ads/adjustments/${again.id}/${path}`, {
        user: finance,
        key: KEY(),
        payload,
      });
    expect((await step2('approve', { expectedVersion: 0 })).statusCode).toBe(200);
    expect(
      data<Adjustment>(await step2('mark-paid', { expectedVersion: 1, utr: 'HDFC26120812345' }))
        .status,
    ).toBe('PAID');

    expect((await close(0)).statusCode).toBe(200);
    expect(await wallet(other.user)).toMatchObject({ cash: '0.00', bonus: '0.00', closed: true });
    const late = await call(app, 'POST', '/vendor/ads/wallet/topups', {
      user: other.user,
      key: KEY(),
      payload: { amount: '5000.00' },
    });
    expect([late.statusCode, reasonOf(late)]).toEqual([409, 'ADVERTISER_CLOSED']);
  });

  it('wallet entries and invoices are append-only', async () => {
    const db = app.diContainer.resolve('db');
    await expect(db.$executeRaw`UPDATE "ad_wallet_entries" SET "reason" = 'x'`).rejects.toThrow();
    await expect(db.$executeRaw`DELETE FROM "ad_invoices"`).rejects.toThrow();
  });
});
