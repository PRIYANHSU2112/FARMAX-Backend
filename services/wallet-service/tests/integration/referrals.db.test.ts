import { istToday } from '@farmx/common/stats';
import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DB_URL,
  buildTestApp,
  call,
  customer,
  data,
  deliverLoyalty,
  errorOf,
  loyalty,
  staff,
} from './harness.js';
import { requestHash } from '../../src/middleware/http.js';

let app: FastifyInstance;
const db = () => app.diContainer.resolve('db');
const referrals = () => app.diContainer.resolve('referralsService');
const DAY = 86_400_000;
const MIN = 100_000; // ₹1,000 minimum referee order (test DB only)
const REWARD = 2_000;

const setSetting = async (key: string, value: unknown) => {
  await app.diContainer.resolve('runInTransaction')((tx) =>
    app.diContainer.resolve('settingsService').setInTx(tx, key, value, randomUUID()),
  );
  app.diContainer.resolve('settingsService').invalidate();
};

const codeOf = async (user: string) => {
  const res = await call(app, 'GET', '/referrals/me', { user });
  expect(res.statusCode, res.body).toBe(200);
  return data<{ code: string }>(res).code;
};

const claim = (user: string, code: string, key = `rc-${randomUUID()}`) =>
  call(app, 'POST', '/referrals/claim', {
    user,
    payload: { code },
    headers: { 'idempotency-key': key },
  });

/** A referrer with a code and a referee attached to it. */
const pair = async (referrer = customer()) => {
  const code = await codeOf(referrer);
  const referee = customer();
  const res = await claim(referee, code);
  expect(res.statusCode, res.body).toBe(200);
  return { referrer, referee, code, id: data<{ id: string }>(res).id };
};

const order = (
  userId: string,
  netPaidPaise = MIN,
  o: { orderId?: string; placedAt?: Date } = {},
) => {
  const orderId = o.orderId ?? randomUUID();
  const now = new Date();
  return deliverLoyalty(app, 'order.delivered.v1', {
    orderId,
    orderNo: `ORD-${orderId.slice(0, 8)}`,
    userId,
    deliveredAt: now.toISOString(),
    placedAt: (o.placedAt ?? now).toISOString(),
    lines: [],
    netPaidPaise,
  }).then(() => orderId);
};

const refunded = (orderId: string, amountPaise: number) => {
  const refundId = randomUUID();
  return deliverLoyalty(app, 'payment.refund_processed.v1', {
    refundId,
    sourceRef: `cancel:${refundId}`,
    paymentId: randomUUID(),
    orderId,
    amountPaise,
    arn: null,
    refundedPaise: amountPaise,
    capturedPaise: amountPaise,
  });
};

const ref = (refereeUserId: string) =>
  db().referral.findUniqueOrThrow({ where: { refereeUserId } });
const points = async (user: string) =>
  data<{ availablePts: number; pendingPts: number }>(await call(app, 'GET', '/rewards', { user }));
const journals = (referralId: string) =>
  db().pointsJournal.findMany({
    where: { idempotencyKey: { in: [`referral:${referralId}`, `referral-reverse:${referralId}`] } },
  });
const lotOf = (referralId: string) =>
  db().pointsLot.findFirstOrThrow({ where: { sourceType: 'REFERRAL', sourceRef: referralId } });

describe.skipIf(DB_URL === undefined)('D-71 Refer & Earn (real Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await setSetting('referralEnabled', false);
    await setSetting('referralMonthlyCap', 10);
  });

  afterAll(async () => {
    await setSetting('referralEnabled', false);
    await setSetting('referralMinOrderPaise', 0);
    await setSetting('referralMonthlyCap', 10);
    await app.close();
  });

  it('launch gate: off → NOT_AVAILABLE / PROGRAM_OFF; cannot enable with a 0 minimum', async () => {
    const user = customer();
    const me = await call(app, 'GET', '/referrals/me', { user });
    expect(data(me)).toEqual({ status: 'NOT_AVAILABLE' });
    expect(errorOf(await claim(user, 'FARMX-RAVI-123')).details?.reason).toBe('PROGRAM_OFF');
    await setSetting('referralMinOrderPaise', 0);
    await expect(setSetting('referralEnabled', true)).rejects.toThrow();
    // Enabled for the rest of this file, in the TEST database only (reset in afterAll).
    await setSetting('referralMinOrderPaise', MIN);
    await setSetting('referralEnabled', true);
  });

  it('code: ×10 first opens → one code (R8), FARMX-<NAME>-<digits>, share text', async () => {
    const user = customer();
    loyalty.names.set(user, 'Lakshmi Prasad');
    const res = await Promise.all(
      Array.from({ length: 10 }, () => call(app, 'GET', '/referrals/me', { user })),
    );
    const codes = new Set(res.map((r) => data<{ code: string }>(r).code));
    expect(codes.size).toBe(1);
    expect([...codes][0]).toMatch(/^FARMX-LAKSHMI-\d{3,5}$/);
    expect(await db().referralCode.count({ where: { userId: user } })).toBe(1);
    const first = res[0];
    if (first === undefined) throw new Error('no response');
    const me = data<{
      shareText: string;
      shareUrl: string;
      reward: { points: number };
      refereeOffer: object;
    }>(first);
    expect(me.shareUrl).toBe(`https://farmx.test/r/${[...codes][0] ?? ''}`);
    expect(me.shareText).toContain(me.shareUrl);
    expect(me.reward.points).toBe(REWARD);
    expect(me.refereeOffer).toEqual({ status: 'NOT_AVAILABLE' });
  });

  it('claim: ×10 double tap → one referral (R7); replay, other key, other body; guards', async () => {
    const referrer = customer();
    const code = await codeOf(referrer);
    const referee = customer();
    const key = `tap-${randomUUID()}`;
    // ×10 straight at the service: the HTTP route allows 5 claims a minute per user (429 after).
    const hash = requestHash({ code });
    const views = await Promise.all(
      Array.from({ length: 10 }, () => referrals().claim(referee, key, hash, code.toLowerCase())),
    );
    expect(new Set(views.map((v) => v.id)).size).toBe(1);
    expect(await db().referral.count({ where: { refereeUserId: referee } })).toBe(1);
    const replay = await claim(referee, ` ${code.toLowerCase()} `, key);
    expect(data<{ id: string }>(replay).id).toBe(views[0]?.id);
    expect(errorOf(await claim(referee, code)).details?.reason).toBe('ALREADY_REFERRED');
    const other = await codeOf(customer());
    expect(errorOf(await claim(referee, other, key)).details?.reason).toBe(
      'IDEMPOTENCY_KEY_REUSED',
    );

    const fresh = customer();
    expect(errorOf(await claim(fresh, 'FARMX-NOBODY-999')).details?.reason).toBe('INVALID_CODE');
    expect(errorOf(await claim(fresh, 'not a code')).details?.reason).toBe('INVALID_CODE');
    expect(errorOf(await claim(referrer, code)).details?.reason).toBe('SELF_REFERRAL');
    // The referee cannot refer their own referrer back (2-cycle).
    expect(errorOf(await claim(referrer, await codeOf(referee))).details?.reason).toBe('CYCLE');

    const why = async (user: string) => errorOf(await claim(user, code)).details?.why;
    const buyer = customer();
    loyalty.orders.set(buyer, 1);
    expect(await why(buyer)).toBe('HAS_ORDERS');
    const old = customer();
    loyalty.createdAt.set(old, new Date(Date.now() - 31 * DAY));
    expect(await why(old)).toBe('ACCOUNT_TOO_OLD');
    const sameSim = customer();
    loyalty.phones.set(sameSim, loyalty.phones.get(referee) ?? 'unset');
    expect(await why(sameSim)).toBe('PHONE_REUSED');

    loyalty.down = true;
    try {
      expect((await claim(customer(), code)).statusCode).toBe(503);
    } finally {
      loyalty.down = false;
    }
  });

  it('qualify: order before the claim never counts (R20); two orders at once → one PENDING reward (R9); matures', async () => {
    const { referrer, referee, id } = await pair();
    const claimedAt = (await ref(referee)).claimedAt;
    await order(referee, MIN * 5, { placedAt: new Date(claimedAt.getTime() - 60_000) });
    expect((await ref(referee)).status).toBe('ATTACHED');
    await order(referee, MIN - 1);
    expect((await ref(referee)).status).toBe('ATTACHED'); // under the minimum

    await Promise.all([order(referee), order(referee)]);
    const r = await ref(referee);
    expect(r).toMatchObject({ status: 'REWARDED', rewardPoints: BigInt(REWARD) });
    expect(await journals(id)).toHaveLength(1);
    expect(await points(referrer)).toMatchObject({ pendingPts: REWARD, availablePts: 0 });
    expect((await lotOf(id)).availableAt.getTime()).toBe(r.matureAt?.getTime());

    await db().pointsLot.updateMany({
      where: { sourceType: 'REFERRAL', sourceRef: id },
      data: { availableAt: new Date(Date.now() - 1_000) },
    });
    await db().referral.update({ where: { id }, data: { matureAt: new Date(Date.now() - 1_000) } });
    await app.diContainer.resolve('rewardsService').matureDue();
    expect(await points(referrer)).toMatchObject({ pendingPts: 0, availablePts: REWARD });
    // After maturing the points are the referrer's: a refund no longer claws back.
    await refunded(r.qualifyingOrderId ?? '', MIN);
    expect((await ref(referee)).status).toBe('REWARDED');
    expect(await points(referrer)).toMatchObject({ availablePts: REWARD });

    const mine = data<{ id: string; pointsState: string }[]>(
      await call(app, 'GET', '/referrals/me/list?limit=10', { user: referrer }),
    );
    expect(mine).toEqual([expect.objectContaining({ id, pointsState: 'AVAILABLE' })]);
    expect((await referrals().mismatches()).filter((m) => m.refId === id)).toEqual([]);
  });

  it('flags → ON_HOLD; approve vs refund in parallel → one terminal state, points net zero (R10)', async () => {
    for (let i = 0; i < 3; i += 1) {
      const referrer = customer();
      const code = await codeOf(referrer);
      const referee = customer();
      loyalty.devices.set(referrer, [`dev-${referee}`]);
      loyalty.devices.set(referee, [`dev-${referee}`]);
      expect((await claim(referee, code)).statusCode).toBe(200);
      const orderId = await order(referee);
      const held = await ref(referee);
      expect(held).toMatchObject({
        status: 'ON_HOLD',
        flags: ['SAME_DEVICE'],
        qualifyingOrderId: orderId,
      });

      const [approved] = await Promise.all([
        call(app, 'POST', `/admin/referrals/${held.id}/approve`, {
          user: staff('wallet.approve', 'wallet.view'),
          payload: { reason: 'checked by phone' },
        }),
        refunded(orderId, MIN),
      ]);
      const end = await ref(referee);
      if (end.status === 'REVERSED') {
        expect(approved.statusCode).toBe(200);
        expect((await journals(held.id)).map((j) => j.kind).sort()).toEqual([
          'REFERRAL',
          'REVERSAL',
        ]);
      } else {
        expect(end.status).toBe('REJECTED');
        expect(errorOf(approved).details?.reason).toBe('NOT_ON_HOLD');
        expect(await journals(held.id)).toHaveLength(0);
      }
      expect(await points(referrer)).toMatchObject({ pendingPts: 0, availablePts: 0 });
    }
  });

  it('clawback vs mature on the same lot in parallel → REVERSED or matured, never both (R11)', async () => {
    for (let i = 0; i < 3; i += 1) {
      const { referrer, referee, id } = await pair();
      const orderId = await order(referee);
      expect((await ref(referee)).status).toBe('REWARDED');
      await db().pointsLot.updateMany({
        where: { sourceType: 'REFERRAL', sourceRef: id },
        data: { availableAt: new Date(Date.now() - 1_000) },
      });
      await Promise.all([
        app.diContainer.resolve('rewardsService').matureDue(),
        refunded(orderId, MIN),
      ]);
      const [r, lot, p] = await Promise.all([ref(referee), lotOf(id), points(referrer)]);
      if (r.status === 'REVERSED') {
        expect(lot.status).toBe('REVERSED');
        expect(p).toMatchObject({ pendingPts: 0, availablePts: 0 });
      } else {
        expect(r.status).toBe('REWARDED');
        expect(lot.status).toBe('AVAILABLE');
        expect(p).toMatchObject({ pendingPts: 0, availablePts: REWARD });
      }
    }
  });

  it('A→B→C→A cycle: three deliveries in parallel, no deadlock (R12)', async () => {
    const [a, b, c] = [customer(), customer(), customer()];
    const [ca, cb, cc] = await Promise.all([codeOf(a), codeOf(b), codeOf(c)]);
    expect((await claim(b, ca)).statusCode).toBe(200);
    expect((await claim(c, cb)).statusCode).toBe(200);
    expect((await claim(a, cc)).statusCode).toBe(200);
    for (let round = 0; round < 3; round += 1) await Promise.all([order(a), order(b), order(c)]);
    expect((await Promise.all([ref(a), ref(b), ref(c)])).map((r) => r.status)).toEqual([
      'REWARDED',
      'REWARDED',
      'REWARDED',
    ]);
    for (const u of [a, b, c]) expect(await points(u)).toMatchObject({ pendingPts: REWARD });
  });

  it('monthly cap: 12 referees at cap 10 in parallel → 10 REWARDED + 2 ON_HOLD (R13)', async () => {
    const referrer = customer();
    const code = await codeOf(referrer);
    const referees = Array.from({ length: 12 }, () => customer());
    for (const r of referees) expect((await claim(r, code)).statusCode).toBe(200);
    await Promise.all(referees.map((r) => order(r)));
    const rows = await db().referral.findMany({ where: { referrerUserId: referrer } });
    const by = (s: string) => rows.filter((r) => r.status === s);
    expect(by('REWARDED')).toHaveLength(10);
    expect(by('ON_HOLD')).toHaveLength(2);
    for (const h of by('ON_HOLD')) expect(h.flags).toEqual(['MONTHLY_CAP']);
    expect(await points(referrer)).toMatchObject({ pendingPts: 10 * REWARD });
  });

  it('user.deleted vs reward in parallel → consistent (R16); deletion cancels open referrals both ways', async () => {
    for (let i = 0; i < 3; i += 1) {
      const { referee, id } = await pair();
      await Promise.all([
        order(referee),
        deliverLoyalty(app, 'user.deleted.v1', { userId: referee, deletedByUserId: null }),
      ]);
      const r = await ref(referee);
      expect(r.refereeMasked).toBe('Deleted user');
      if (r.status === 'REWARDED') expect(await journals(id)).toHaveLength(1);
      else {
        expect(r.status).toBe('CANCELLED');
        expect(await journals(id)).toHaveLength(0);
      }
    }
    // A deleted referrer: their open referrals are cancelled and their code is disabled.
    const { referrer, referee, code } = await pair();
    await deliverLoyalty(app, 'user.deleted.v1', { userId: referrer, deletedByUserId: null });
    expect(await ref(referee)).toMatchObject({
      status: 'CANCELLED',
      decisionReason: 'USER_DELETED',
    });
    expect(errorOf(await claim(customer(), code)).details?.reason).toBe('CODE_DISABLED');
  });

  it('expire job: ATTACHED past qualifyBy → EXPIRED once; a late order does nothing', async () => {
    const { referee, id } = await pair();
    await db().referral.update({
      where: { id },
      data: { qualifyBy: new Date(Date.now() - 1_000) },
    });
    await Promise.all([referrals().expireDue(), referrals().expireDue()]);
    expect(await ref(referee)).toMatchObject({ status: 'EXPIRED' });
    expect(
      await db().outboxEvent.count({
        where: {
          type: 'referral.status_changed.v1',
          payload: { path: ['data', 'referralId'], equals: id },
        },
      }),
    ).toBe(2); // ATTACHED, EXPIRED
    await order(referee);
    expect((await ref(referee)).status).toBe('EXPIRED');
  });

  it('admin: disable a code → open referrals CANCELLED, new claims refused; reject; audit', async () => {
    const { referee, code, id } = await pair();
    const admin = staff('wallet.adjust', 'wallet.view');
    const res = await call(app, 'POST', `/admin/referrals/codes/${code}/disable`, {
      user: admin,
      payload: { reason: 'fraud ring' },
    });
    expect(data(res)).toEqual({ code, status: 'DISABLED', cancelled: 1 });
    expect(await ref(referee)).toMatchObject({
      status: 'CANCELLED',
      decisionReason: 'CODE_DISABLED',
    });
    expect(errorOf(await claim(customer(), code)).details?.reason).toBe('CODE_DISABLED');
    const again = await call(app, 'POST', `/admin/referrals/codes/${code}/disable`, {
      user: admin,
      payload: { reason: 'fraud ring' },
    });
    expect(errorOf(again).details?.reason).toBe('ALREADY_DISABLED');
    expect(
      await db().walletAuditLog.count({ where: { targetId: (await ref(referee)).codeId } }),
    ).toBe(1);

    const open = await pair();
    const checker = staff('wallet.approve', 'wallet.view');
    const rejected = await call(app, 'POST', `/admin/referrals/${open.id}/reject`, {
      user: checker,
      payload: { reason: 'same family' },
    });
    expect(data(rejected)).toMatchObject({ status: 'REJECTED', decisionReason: 'same family' });
    const got = await call(app, 'GET', `/admin/referrals/${id}`, { user: checker });
    expect(data(got)).toMatchObject({ id, status: 'CANCELLED' });
    expect(
      (await call(app, 'GET', `/admin/referrals/${id}`, { user: customer() })).statusCode,
    ).toBe(403);
  });

  it('admin list: newest claims first, code on rows, cursor pages with equal createdAt, optional range', async () => {
    const referrer = customer();
    const code = await codeOf(referrer);
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await claim(customer(), code);
      expect(res.statusCode, res.body).toBe(200);
      ids.push(data<{ id: string }>(res).id);
    }
    const [oldest, a, b, newest] = ids as [string, string, string, string];
    // a and b claimed in the same instant (id breaks the tie); oldest 40 days ago.
    await db().referral.updateMany({
      where: { id: { in: [a, b] } },
      data: { createdAt: new Date() },
    });
    await db().referral.update({
      where: { id: oldest },
      data: { createdAt: new Date(Date.now() - 40 * DAY) },
    });
    const viewer = staff('wallet.view');
    const walk = async (q: string) => {
      const rows: Record<string, unknown>[] = [];
      let cursor: string | null = null;
      do {
        const res = await call(
          app,
          'GET',
          `/admin/referrals?referrerUserId=${referrer}&limit=1${q}${cursor === null ? '' : `&cursor=${cursor}`}`,
          { user: viewer },
        );
        expect(res.statusCode, res.body).toBe(200);
        const body = res.json<{
          data: Record<string, unknown>[];
          meta: { nextCursor: string | null };
        }>();
        rows.push(...body.data);
        cursor = body.meta.nextCursor;
      } while (cursor !== null);
      return rows;
    };
    const all = await walk('');
    expect(all.map((r) => r.id)).toEqual([b, a, newest, oldest]);
    expect(all.every((r) => r.code === code && r.codeStatus === 'ACTIVE')).toBe(true);
    const from = encodeURIComponent(new Date(Date.now() - 10 * DAY).toISOString());
    expect((await walk(`&from=${from}`)).map((r) => r.id)).toEqual([b, a, newest]);
    expect(
      (await call(app, 'GET', '/admin/referrals?from=2026-11-30&to=2026-11-01', { user: viewer }))
        .statusCode,
    ).toBe(422);
    const one = data(await call(app, 'GET', `/admin/referrals/${newest}`, { user: viewer }));
    expect(one).toMatchObject({ id: newest, code, codeStatus: 'ACTIVE' });
  });

  it('stats: counts by claim day (IST) and the rewards of the REWARDED ones', async () => {
    const viewer = staff('wallet.view');
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const read = async () =>
      data<{
        total: number;
        byStatus: Record<string, number>;
        rewardedPoints: number;
        rewardedValuePaise: number;
      }>(
        await call(app, 'GET', `/admin/referrals/stats?from=${today}&to=${today}`, {
          user: viewer,
        }),
      );
    const before = await read();
    const { referee } = await pair();
    await pair();
    await order(referee);
    const after = await read();
    const diff = (s: string) => (after.byStatus[s] ?? 0) - (before.byStatus[s] ?? 0);
    expect(after.total - before.total).toBe(2);
    expect(diff('REWARDED')).toBe(1);
    expect(diff('ATTACHED')).toBe(1);
    expect(after.rewardedPoints - before.rewardedPoints).toBe(REWARD);
    expect((await call(app, 'GET', '/admin/referrals/stats', { user: viewer })).statusCode).toBe(
      422,
    );
  });

  it('approve ×10 on one ON_HOLD referral → one REWARDED, 9 × 409, points given once', async () => {
    const referrer = customer();
    const code = await codeOf(referrer);
    const referee = customer();
    loyalty.devices.set(referrer, [`dev-${referee}`]);
    loyalty.devices.set(referee, [`dev-${referee}`]);
    expect((await claim(referee, code)).statusCode).toBe(200);
    await order(referee);
    const held = await ref(referee);
    expect(held.status).toBe('ON_HOLD');
    expect(
      (await db().referral.findUniqueOrThrow({ where: { id: held.id } })).heldAt,
    ).toBeInstanceOf(Date);
    const res = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `/admin/referrals/${held.id}/approve`, {
          user: staff('wallet.approve', 'wallet.view'),
          payload: { reason: 'checked by phone' },
        }),
      ),
    );
    const won = res.filter((r) => r.statusCode === 200);
    expect(won).toHaveLength(1);
    expect(res.filter((r) => errorOf(r).details?.reason === 'NOT_ON_HOLD')).toHaveLength(9);
    expect(data(won[0]!)).toMatchObject({ status: 'REWARDED', code, codeStatus: 'ACTIVE' });
    expect((await journals(held.id)).map((j) => j.kind)).toEqual(['REFERRAL']);
    expect(await points(referrer)).toMatchObject({ pendingPts: REWARD });
    const day = istToday();
    const sla = data<{ inSla: number }>(
      await call(app, 'GET', `/admin/referrals/sla?from=${day}&to=${day}`, {
        user: staff('wallet.view'),
      }),
    );
    expect(sla.inSla).toBeGreaterThanOrEqual(1);
  });

  it('disable a code vs 10 claims in parallel → no ATTACHED referral left on the disabled code', async () => {
    const code = await codeOf(customer());
    const [disabled, ...claims] = await Promise.all([
      call(app, 'POST', `/admin/referrals/codes/${code}/disable`, {
        user: staff('wallet.adjust', 'wallet.view'),
        payload: { reason: 'posted on a coupon site' },
      }),
      ...Array.from({ length: 10 }, () => claim(customer(), code)),
    ]);
    expect(disabled.statusCode, disabled.body).toBe(200);
    for (const c of claims) {
      if (c.statusCode !== 200) expect(errorOf(c).details?.reason).toBe('CODE_DISABLED');
    }
    const row = await db().referralCode.findUniqueOrThrow({ where: { code } });
    expect(row.status).toBe('DISABLED');
    const left = await db().referral.findMany({ where: { codeId: row.id } });
    expect(left.every((r) => r.status === 'CANCELLED')).toBe(true);
    expect(left).toHaveLength(claims.filter((c) => c.statusCode === 200).length);
    expect(data<{ cancelled: number }>(disabled).cancelled).toBe(left.length);
  });
});
