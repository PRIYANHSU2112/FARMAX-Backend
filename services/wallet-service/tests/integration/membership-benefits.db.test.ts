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
  loyalty,
  staff,
} from './harness.js';

let app: FastifyInstance;
const db = () => app.diContainer.resolve('db');
const membership = () => app.diContainer.resolve('membershipService');
const DAY = 86_400_000;
const GOLD = 50_000;

const setSetting = async (key: string, value: unknown) => {
  await app.diContainer.resolve('runInTransaction')((tx) =>
    app.diContainer.resolve('settingsService').setInTx(tx, key, value, randomUUID()),
  );
  app.diContainer.resolve('settingsService').invalidate();
};

/** Gold: 2 % + 2 free consults a quarter + two CUSTOM rows; Platinum adds priority + freight. */
const publish = async () => {
  await db().membershipProgramVersion.updateMany({
    where: { status: 'DRAFT' },
    data: { status: 'DISCARDED' },
  });
  const created = await call(app, 'POST', '/admin/membership/programs', {
    user: staff('wallet.configure', 'wallet.view'),
    payload: {
      validityMonths: 12,
      graceDays: 30,
      lapseNoticeDays: 7,
      reason: 'D-72 benefits test',
      tiers: [
        { code: 'MEMBER', name: 'Member', rank: 0, thresholdPaise: 0, benefits: [] },
        {
          code: 'GOLD',
          name: 'Gold',
          rank: 1,
          thresholdPaise: GOLD,
          benefits: [
            { type: 'PRICE_DISCOUNT_PCT', label: '2% member price', percentBp: 200 },
            { type: 'FREE_TELE_CONSULT', label: '2 consults', quantity: 2, period: 'QUARTER' },
            { type: 'CUSTOM', label: 'Account manager' },
            { type: 'CUSTOM', label: 'Farm visit' },
            { type: 'LAB_CREDIT', label: 'Lab credit', amountPaise: 10_000, period: 'QUARTER' },
            {
              type: 'FREE_FREIGHT',
              label: '4 free deliveries a month',
              deliveryMode: 'FREE',
              quantity: 4,
              period: 'MONTH',
              minOrderPaise: 99_900,
              maxWeightGrams: 50_000,
              coldPercentBp: 2_500,
              afterQuotaPercentBp: 5_000,
            },
          ],
        },
        {
          code: 'PLATINUM',
          name: 'Platinum',
          rank: 2,
          thresholdPaise: GOLD * 4,
          benefits: [
            { type: 'PRICE_DISCOUNT_PCT', label: '3% member price', percentBp: 300 },
            { type: 'PRIORITY_FULFILMENT', label: 'Priority fulfilment' },
            { type: 'FREE_FREIGHT', label: 'Free freight', minOrderPaise: 200_000 },
          ],
        },
      ],
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  const id = data<{ id: string }>(created).id;
  const res = await call(app, 'POST', `/admin/membership/programs/${id}/publish`, {
    user: staff('wallet.approve', 'wallet.view'),
    payload: { reason: 'go live' },
  });
  expect(res.statusCode, res.body).toBe(200);
  app.diContainer.resolve('membershipProgramsService').invalidate();
};

/** A Gold member: one settled delivered order above the threshold, evaluated. */
const goldMember = async () => {
  const userId = customer();
  const orderId = randomUUID();
  const deliveredAt = new Date(Date.now() - 20 * DAY);
  await deliverLoyalty(app, 'order.delivered.v1', {
    orderId,
    orderNo: `ORD-${orderId.slice(0, 8)}`,
    userId,
    deliveredAt: deliveredAt.toISOString(),
    placedAt: new Date(deliveredAt.getTime() - DAY).toISOString(),
    lines: [],
    netPaidPaise: GOLD + 1_000,
  });
  await membership().evaluateUser(userId);
  return userId;
};

const internal = (method: 'GET' | 'POST', url: string, payload?: object) =>
  call(app, method, `/internal/membership${url}`, {
    internal: true,
    ...(payload === undefined ? {} : { payload }),
  });

const consume = (userId: string, refId: string) =>
  internal('POST', '/benefits/consume', { userId, type: 'FREE_TELE_CONSULT', refId });
const release = (refId: string) =>
  internal('POST', '/benefits/release', { type: 'FREE_TELE_CONSULT', refId });

interface Consumed {
  granted: boolean;
  reason?: string;
  remaining?: number;
}

describe.skipIf(DB_URL === undefined)('D-72 membership benefits (real Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await publish();
    await setSetting('membershipLaunched', true);
  });

  afterAll(async () => {
    await setSetting('membershipLaunched', false);
    await app.close();
  });

  it('DB CHECK: CUSTOM carries no numbers; two CUSTOM rows per tier are fine', async () => {
    // Published tiers are immutable (trigger): check the CHECK on a draft (POST without tiers clones).
    const draft = await call(app, 'POST', '/admin/membership/programs', {
      user: staff('wallet.configure', 'wallet.view'),
      payload: { reason: 'clone for the CHECK test' },
    });
    expect(draft.statusCode, draft.body).toBe(201);
    const gold = await db().membershipTier.findFirst({
      where: { code: 'GOLD', versionId: data<{ id: string }>(draft).id },
    });
    if (gold === null) throw new Error('no draft GOLD tier');
    await expect(
      db().membershipBenefit.create({
        data: {
          tierId: gold.id,
          type: 'CUSTOM',
          label: 'Bad custom',
          percentBp: 100,
          sortOrder: 9,
        },
      }),
    ).rejects.toThrow(/membership_benefits_type_chk/);
    await expect(
      db().membershipBenefit.create({
        data: {
          tierId: gold.id,
          type: 'PRICE_DISCOUNT_PCT',
          label: 'Second %',
          percentBp: 100,
          sortOrder: 9,
        },
      }),
    ).rejects.toThrow();
    await db().membershipBenefit.create({
      data: { tierId: gold.id, type: 'CUSTOM', label: 'Third custom', sortOrder: 9 },
    });
    // D-80: the delivery fields, on a tier without the benefit.
    const member = await db().membershipTier.findFirst({
      where: { code: 'MEMBER', versionId: gold.versionId },
    });
    for (const bad of [
      { deliveryMode: 'PERCENT' as const },
      { deliveryMode: 'FIXED_FEE' as const },
      { quantity: 4, period: 'NONE' as const },
      { afterQuotaPercentBp: 5_000 },
      { type: 'PRIORITY_FULFILMENT' as const, maxDistanceKm: 50 },
    ])
      await expect(
        db().membershipBenefit.create({
          data: {
            tierId: member?.id ?? '',
            type: 'FREE_FREIGHT',
            label: 'x',
            sortOrder: 9,
            ...bad,
          },
        }),
        JSON.stringify(bad),
      ).rejects.toThrow(/membership_benefits_delivery_chk/);
    await call(
      app,
      'POST',
      `/admin/membership/programs/${data<{ id: string }>(draft).id}/discard`,
      {
        user: staff('wallet.configure', 'wallet.view'),
        payload: { reason: 'test done' },
      },
    );
  });

  it('internal read: LIVE benefits only, usage; base tier and launch-off answer no benefits', async () => {
    const userId = await goldMember();
    const r = data<{
      launched: boolean;
      tierCode: string;
      rank: number;
      benefits: { type: string; label: string }[];
      usage: { type: string; remaining: number }[];
    }>(await internal('GET', `/benefits/${userId}`));
    expect(r.launched).toBe(true);
    expect(r.tierCode).toBe('GOLD');
    expect(r.rank).toBe(1);
    expect(r.benefits.map((b) => b.type)).toEqual([
      'PRICE_DISCOUNT_PCT',
      'FREE_TELE_CONSULT',
      'CUSTOM',
      'CUSTOM',
      'FREE_FREIGHT',
    ]);
    expect(r.usage).toMatchObject([
      { type: 'FREE_TELE_CONSULT', remaining: 2 },
      { type: 'FREE_FREIGHT', remaining: 4, period: 'MONTH' },
    ]);
    expect(r.benefits.at(-1)).toMatchObject({
      deliveryMode: 'FREE',
      quantity: 4,
      maxWeightGrams: 50_000,
      maxDistanceKm: null,
      coldPercentBp: 2_500,
      afterQuotaPercentBp: 5_000,
    });

    const nobody = data<{ rank: number; benefits: unknown[] }>(
      await internal('GET', `/benefits/${randomUUID()}`),
    );
    expect(nobody).toMatchObject({ rank: 0, benefits: [] });

    await setSetting('membershipLaunched', false);
    try {
      expect(data(await internal('GET', `/benefits/${userId}`))).toMatchObject({
        launched: false,
        benefits: [],
      });
    } finally {
      await setSetting('membershipLaunched', true);
    }
  });

  it('20 parallel consumes with quantity 2 → exactly 2 granted; repeat is idempotent', async () => {
    const userId = await goldMember();
    const refs = Array.from({ length: 20 }, () => randomUUID());
    const res = await Promise.all(refs.map((ref) => consume(userId, ref)));
    const out = res.map((r) => data<Consumed>(r));
    expect(out.filter((o) => o.granted)).toHaveLength(2);
    expect(out.filter((o) => o.reason === 'USED_UP')).toHaveLength(18);
    const winner = refs[out.findIndex((o) => o.granted)] ?? '';
    expect(data<Consumed>(await consume(userId, winner)).granted).toBe(true);
    expect(await db().membershipBenefitUse.count({ where: { userId, status: 'ACTIVE' } })).toBe(2);
    // The status screen shows the same allowance.
    const s = data<{ usage: { items: { used: number; remaining: number }[] } }>(
      await call(app, 'GET', '/membership/status', { user: userId }),
    );
    expect(s.usage.items).toMatchObject([{ used: 2, remaining: 0 }, { used: 0 }]);
  });

  it('release, then consume with the same refId → ACTIVE again; no quota left → USED_UP', async () => {
    const userId = await goldMember();
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    expect(data<Consumed>(await consume(userId, a)).granted).toBe(true);
    expect(data<Consumed>(await consume(userId, b)).granted).toBe(true);
    expect(data<{ released: boolean }>(await release(a)).released).toBe(true);
    expect(data<{ released: boolean }>(await release(a)).released).toBe(false);
    // `a` comes back (one slot free), then `c` finds the quarter full.
    expect(data<Consumed>(await consume(userId, a))).toMatchObject({ granted: true, remaining: 0 });
    expect(data<Consumed>(await consume(userId, c))).toMatchObject({
      granted: false,
      reason: 'USED_UP',
    });
    // Release b, use c; now `b` (released) cannot come back: the quarter is full again.
    await release(b);
    expect(data<Consumed>(await consume(userId, c)).granted).toBe(true);
    expect(data<Consumed>(await consume(userId, b))).toMatchObject({
      granted: false,
      reason: 'USED_UP',
    });
    const rows = await db().membershipBenefitUse.findMany({ where: { userId } });
    expect(
      rows.map((r) => `${r.refId === a ? 'a' : r.refId === b ? 'b' : 'c'}:${r.status}`).sort(),
    ).toEqual(['a:ACTIVE', 'b:RELEASED', 'c:ACTIVE']);
  });

  it('a base-tier user and a refId of another user are refused', async () => {
    expect(data<Consumed>(await consume(customer(), randomUUID()))).toMatchObject({
      granted: false,
      reason: 'NO_BENEFIT',
    });
    const owner = await goldMember();
    const ref = randomUUID();
    expect(data<Consumed>(await consume(owner, ref)).granted).toBe(true);
    const other = await goldMember();
    expect((await consume(other, ref)).statusCode).toBe(409);
  });

  // ── D-80 P6: counted free deliveries ──

  const useDelivery = async (userId: string, orderId: string) =>
    data<Consumed>(
      await internal('POST', '/benefits/consume', { userId, type: 'FREE_FREIGHT', refId: orderId }),
    );
  const left = async (userId: string, refId?: string) =>
    data<{ usage: { type: string; remaining: number }[] }>(
      await internal('GET', `/benefits/${userId}${refId === undefined ? '' : `?refId=${refId}`}`),
    ).usage.find((u) => u.type === 'FREE_FREIGHT')?.remaining;
  const order = (type: string, orderId: string, scope = 'FULL') =>
    deliverLoyalty(app, type, {
      orderId,
      orderNo: 'ORD-IT',
      reservationId: null,
      scope,
      lines: [],
      reasonCode: 'IT',
    });

  it('10 orders race for the last free delivery of the month → exactly one gets it', async () => {
    const userId = await goldMember();
    for (let i = 0; i < 3; i += 1) await useDelivery(userId, randomUUID());
    expect(await left(userId)).toBe(1);
    const out = await Promise.all(
      Array.from({ length: 10 }, () => useDelivery(userId, randomUUID())),
    );
    expect(out.filter((o) => o.granted)).toHaveLength(1);
    expect(out.filter((o) => o.reason === 'USED_UP')).toHaveLength(9);
    expect(await left(userId)).toBe(0);
  });

  it('a checkout retried after a crash sees the same allowance and replays its own use', async () => {
    const userId = await goldMember();
    const orderId = randomUUID();
    expect(await useDelivery(userId, orderId)).toMatchObject({ granted: true, remaining: 3 });
    expect(await left(userId)).toBe(3);
    expect(await left(userId, orderId)).toBe(4);
    expect(await useDelivery(userId, orderId)).toMatchObject({ granted: true, remaining: 3 });
  });

  it('rejected, cancelled or failed order → given back once; a partial cancel keeps it used', async () => {
    const userId = await goldMember();
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of ids) await useDelivery(userId, id);
    expect(await left(userId)).toBe(1);
    await order('order.cancelled.v1', ids[0]!, 'PARTIAL');
    expect(await left(userId)).toBe(1);
    await order('order.cancelled.v1', ids[0]!);
    await order('order.rejected.v1', ids[1]!);
    await order('order.failed.v1', ids[2]!);
    await order('order.failed.v1', ids[2]!);
    expect(await left(userId)).toBe(4);
  });

  it('orphan job: no order or a closed one → given back; a live order is checked only once', async () => {
    const userId = await goldMember();
    const [gone, closed, live, fresh] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const id of [gone, closed, live, fresh]) await useDelivery(userId, id);
    const old = new Date(Date.now() - 31 * 60_000);
    await db().membershipBenefitUse.updateMany({
      where: { refId: { in: [gone, closed, live] } },
      data: { updatedAt: old },
    });
    loyalty.statuses.set(closed, 'REJECTED').set(live, 'CONFIRMED');
    const benefits = app.diContainer.resolve('membershipBenefitsService');
    loyalty.down = true;
    await expect(benefits.releaseOrphanDeliveries()).rejects.toThrow(); // never guesses
    loyalty.down = false;
    await benefits.releaseOrphanDeliveries();
    const rows = await db().membershipBenefitUse.findMany({ where: { userId } });
    const of = (id: string) => rows.find((r) => r.refId === id);
    expect(of(gone)?.status).toBe('RELEASED');
    expect(of(closed)?.status).toBe('RELEASED');
    expect(of(live)).toMatchObject({ status: 'ACTIVE' });
    expect(of(live)?.verifiedAt).not.toBeNull();
    expect(of(fresh)).toMatchObject({ status: 'ACTIVE', verifiedAt: null });
  });

  it('admin body refuses delivery fields that do not fit together', async () => {
    const post = (benefit: object) =>
      call(app, 'POST', '/admin/membership/programs', {
        user: staff('wallet.configure', 'wallet.view'),
        payload: {
          reason: 'bad delivery benefit',
          tiers: [
            { code: 'MEMBER', name: 'Member', rank: 0, thresholdPaise: 0, benefits: [] },
            {
              code: 'GOLD',
              name: 'Gold',
              rank: 1,
              thresholdPaise: GOLD,
              benefits: [{ type: 'FREE_FREIGHT', label: 'Delivery', ...benefit }],
            },
          ],
        },
      });
    for (const bad of [
      { deliveryMode: 'PERCENT' },
      { deliveryMode: 'FIXED_FEE' },
      { deliveryMode: 'FREE', percentBp: 100 },
      { quantity: 4 },
      { afterQuotaPercentBp: 5_000 },
      { type: 'PRIORITY_FULFILMENT', deliveryMode: 'FREE' },
    ])
      expect((await post(bad)).statusCode, JSON.stringify(bad)).toBe(422);
  });
});
