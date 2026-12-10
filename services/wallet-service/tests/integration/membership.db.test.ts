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

let app: FastifyInstance;
const db = () => app.diContainer.resolve('db');
const membership = () => app.diContainer.resolve('membershipService');
const DAY = 86_400_000;
const GOLD = 50_000;
const PLATINUM = 200_000;

const setSetting = async (key: string, value: unknown) => {
  await app.diContainer.resolve('runInTransaction')((tx) =>
    app.diContainer.resolve('settingsService').setInTx(tx, key, value, randomUUID()),
  );
  app.diContainer.resolve('settingsService').invalidate();
};

const tiers = (graceDays = 30) => ({
  validityMonths: 12,
  graceDays,
  lapseNoticeDays: 7,
  reason: 'integration test',
  tiers: [
    { code: 'MEMBER', name: 'Member', rank: 0, thresholdPaise: 0, benefits: [] },
    {
      code: 'GOLD',
      name: 'Gold',
      rank: 1,
      thresholdPaise: GOLD,
      benefits: [
        { type: 'PRICE_DISCOUNT_PCT', label: '2% extra rebate', percentBp: 200 },
        { type: 'FREE_TELE_CONSULT', label: '2 consults', quantity: 2, period: 'QUARTER' },
      ],
    },
    {
      code: 'PLATINUM',
      name: 'Platinum',
      rank: 2,
      thresholdPaise: PLATINUM,
      benefits: [{ type: 'PRICE_DISCOUNT_PCT', label: '3% extra rebate', percentBp: 300 }],
    },
  ],
});

const maker = () => staff('wallet.configure', 'wallet.view');
const checker = () => staff('wallet.approve', 'wallet.view');

/** A published program in force now (discards any leftover draft first). */
const publish = async (graceDays = 30, effectiveFrom?: string) => {
  await db().membershipProgramVersion.updateMany({
    where: { status: 'DRAFT' },
    data: { status: 'DISCARDED' },
  });
  const created = await call(app, 'POST', '/admin/membership/programs', {
    user: maker(),
    payload: tiers(graceDays),
  });
  expect(created.statusCode).toBe(201);
  const id = data<{ id: string }>(created).id;
  const res = await call(app, 'POST', `/admin/membership/programs/${id}/publish`, {
    user: checker(),
    payload: { reason: 'go live', ...(effectiveFrom === undefined ? {} : { effectiveFrom }) },
  });
  expect(res.statusCode, res.body).toBe(200);
  return id;
};

const delivered = (
  userId: string,
  netPaidPaise: number,
  o: { orderId?: string; daysAgo?: number; refundedPaise?: number } = {},
) => {
  const orderId = o.orderId ?? randomUUID();
  const deliveredAt = new Date(Date.now() - (o.daysAgo ?? 10) * DAY);
  return deliverLoyalty(app, 'order.delivered.v1', {
    orderId,
    orderNo: `ORD-${orderId.slice(0, 8)}`,
    userId,
    deliveredAt: deliveredAt.toISOString(),
    placedAt: new Date(deliveredAt.getTime() - DAY).toISOString(),
    lines: [],
    netPaidPaise,
    ...(o.refundedPaise === undefined ? {} : { refundedPaise: o.refundedPaise }),
  }).then(() => orderId);
};

const refunded = (orderId: string, amountPaise: number, refundId: string = randomUUID()) =>
  deliverLoyalty(app, 'payment.refund_processed.v1', {
    refundId,
    sourceRef: `cancel:${refundId}`,
    paymentId: randomUUID(),
    orderId,
    amountPaise,
    arn: null,
    refundedPaise: amountPaise,
    capturedPaise: amountPaise,
  });

const account = (userId: string) => db().membershipAccount.findUnique({ where: { userId } });
/** Oldest first; JOINED and its UPGRADED share one transaction (same createdAt): JOINED first. */
const history = async (userId: string) =>
  (await db().membershipTierChange.findMany({ where: { userId } })).sort(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      Number(b.kind === 'JOINED') - Number(a.kind === 'JOINED'),
  );
const events = (type: string, userId: string) =>
  db().outboxEvent.count({
    where: { type, payload: { path: ['data', 'userId'], equals: userId } },
  });
const spendOf = async (userId: string) => {
  const s = await membership().account(userId);
  return s.spend;
};

describe.skipIf(DB_URL === undefined)('D-71 membership (real Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await db().membershipRun.deleteMany({ where: { kind: 'BACKFILL' } });
    await setSetting('membershipLaunched', false);
  });

  afterAll(async () => {
    await setSetting('membershipLaunched', false);
    await app.close();
  });

  it('programs: one draft (R14), If-Match, maker ≠ checker, publish rules, immutable', async () => {
    await db().membershipProgramVersion.updateMany({
      where: { status: 'DRAFT' },
      data: { status: 'DISCARDED' },
    });
    const a = maker();
    const res = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', '/admin/membership/programs', { user: a, payload: tiers(3) }),
      ),
    );
    expect(res.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(res.filter((r) => errorOf(r).details?.reason === 'DRAFT_EXISTS')).toHaveLength(9);
    const winner = res.find((r) => r.statusCode === 201);
    if (winner === undefined) throw new Error('no draft');
    const draft = data<{ id: string; version: number }>(winner);

    const stale = await call(app, 'PUT', `/admin/membership/programs/${draft.id}`, {
      user: a,
      payload: { graceDays: 3, reason: 'x stale' },
      headers: { 'if-match': String(draft.version + 5) },
    });
    expect(errorOf(stale).details?.reason).toBe('VERSION_CONFLICT');

    const b = checker();
    const tooShortGrace = await call(
      app,
      'POST',
      `/admin/membership/programs/${draft.id}/publish`,
      {
        user: b,
        payload: { reason: 'grace 3 < hold 7' },
      },
    );
    expect(tooShortGrace.statusCode).toBe(422);

    // The creator may not publish their own draft.
    const own = staff('wallet.configure', 'wallet.approve');
    const ownDraft = await call(app, 'PUT', `/admin/membership/programs/${draft.id}`, {
      user: own,
      payload: { graceDays: 30, reason: 'fix grace' },
    });
    expect(ownDraft.statusCode).toBe(200);
    const selfPublish = await call(app, 'POST', `/admin/membership/programs/${draft.id}/publish`, {
      user: own,
      payload: { reason: 'self' },
    });
    expect(selfPublish.statusCode).toBe(403);

    const ok = await call(app, 'POST', `/admin/membership/programs/${draft.id}/publish`, {
      user: b,
      payload: { reason: 'approved' },
    });
    expect(ok.statusCode).toBe(200);
    expect(data<{ status: string }>(ok).status).toBe('PUBLISHED');

    const edit = await call(app, 'PUT', `/admin/membership/programs/${draft.id}`, {
      user: a,
      payload: { graceDays: 40, reason: 'too late' },
    });
    expect(errorOf(edit).details?.reason).toBe('NOT_DRAFT');
    await expect(
      db().membershipProgramVersion.update({ where: { id: draft.id }, data: { graceDays: 99 } }),
    ).rejects.toThrow();
  });

  it('facts: delivered ×10 → one (R1), refund ×10 → one (R3), arrival order does not matter (R2)', async () => {
    const user = customer();
    const orderId = randomUUID();
    await Promise.all(
      Array.from({ length: 10 }, () => delivered(user, 10_000, { orderId }).catch(() => undefined)),
    );
    expect(await db().membershipOrderFact.count({ where: { orderId } })).toBe(1);
    const refundId = randomUUID();
    await Promise.all(
      Array.from({ length: 10 }, () => refunded(orderId, 1_000, refundId).catch(() => undefined)),
    );
    expect(await db().membershipOrderRefund.count({ where: { orderId } })).toBe(1);

    // Refund BEFORE delivery (included in netPaid) vs AFTER: the same counted value.
    const u2 = customer();
    const early = randomUUID();
    await refunded(early, 1_000);
    await delivered(u2, 9_000, { orderId: early, refundedPaise: 1_000 });
    const u3 = customer();
    const late = await delivered(u3, 10_000, { refundedPaise: 0 });
    await refunded(late, 1_000);
    await publish();
    await membership().evaluateUser(u2);
    await membership().evaluateUser(u3);
    expect((await spendOf(u2)).settledPaise).toBe(9_000);
    expect((await spendOf(u3)).settledPaise).toBe(9_000);
  });

  it('evaluate: JOINED + UPGRADED, silent before launch; ×10 in parallel = one of each (R4)', async () => {
    await publish();
    const user = customer();
    await delivered(user, GOLD + 10_000);
    await Promise.all(Array.from({ length: 10 }, () => membership().evaluateUser(user)));
    const h = await history(user);
    expect(h.map((c) => c.kind)).toEqual(['JOINED', 'UPGRADED']);
    expect(h.every((c) => c.silent)).toBe(true);
    expect((await account(user))?.tierCode).toBe('GOLD');
    expect(await events('membership.tier_changed.v1', user)).toBe(2);
  });

  it('deadline: WAIT for orders in their hold, then RENEWED at D + H, not GRACE (R21)', async () => {
    await publish();
    const user = customer();
    await delivered(user, 40_000, { daysAgo: 30 });
    await delivered(user, 20_000, { daysAgo: 1 }); // still in its 7-day hold
    await db().membershipAccount.create({
      data: {
        userId: user,
        tierCode: 'GOLD',
        status: 'ACTIVE',
        tierSince: new Date(Date.now() - 300 * DAY),
        validUntil: new Date(Date.now() - 3_600_000),
      },
    });
    expect(await membership().evaluateUser(user)).toBe('WAIT');
    expect((await account(user))?.status).toBe('ACTIVE');
    expect(await membership().evaluateUser(user, new Date(Date.now() + 7 * DAY))).toBe('RENEWED');
    const a = await account(user);
    expect(a?.status).toBe('ACTIVE');
    expect(a?.validUntil?.getTime()).toBeGreaterThan(Date.now() + 300 * DAY);
  });

  it('lapse → grace → downgrade → upgrade → lapse again: version keys never collide (R4)', async () => {
    await publish();
    const user = customer();
    const first = await delivered(user, GOLD + 1_000);
    await membership().evaluateUser(user);
    const lapse = async (orderId: string) => {
      await refunded(orderId, GOLD + 1_000);
      await db().membershipAccount.update({
        where: { userId: user },
        data: { validUntil: new Date(Date.now() - 60_000) },
      });
      await membership().reviewDue();
      expect((await account(user))?.status).toBe('GRACE');
      await db().membershipAccount.update({
        where: { userId: user },
        data: { graceUntil: new Date(Date.now() - 60_000) },
      });
      await membership().reviewDue();
      const a = await account(user);
      expect(a).toMatchObject({ status: 'ACTIVE', tierCode: 'MEMBER', validUntil: null });
    };
    await lapse(first);
    const second = await delivered(user, GOLD + 1_000);
    await membership().evaluateUser(user);
    expect((await account(user))?.tierCode).toBe('GOLD');
    await lapse(second);
    expect((await history(user)).map((c) => c.kind)).toEqual([
      'JOINED',
      'UPGRADED',
      'GRACE_STARTED',
      'DOWNGRADED',
      'UPGRADED',
      'GRACE_STARTED',
      'DOWNGRADED',
    ]);
  });

  it('status: NOT_AVAILABLE before launch; after launch tier, progress, lapse modal; notice ×10 = 1 (R5); remind ×10 = 1 (R6)', async () => {
    await publish();
    const user = customer();
    expect(data(await call(app, 'GET', '/membership/status', { user }))).toEqual({
      status: 'NOT_AVAILABLE',
    });
    await delivered(user, GOLD + 5_000, { daysAgo: 20 });
    await membership().evaluateUser(user);
    await setSetting('membershipLaunched', true);
    try {
      // Spend gone + 3 days left: the lapse modal shows.
      const orderId =
        (await db().membershipOrderFact.findFirst({ where: { userId: user } }))?.orderId ?? '';
      await refunded(orderId, GOLD + 5_000);
      await db().membershipAccount.update({
        where: { userId: user },
        data: { validUntil: new Date(Date.now() + 3 * DAY) },
      });
      const s = data<{
        status: string;
        tier: { code: string; benefits: { availability: string }[] };
        nextTier: { code: string; shortfallPaise: number };
        lapseWarning: { show: boolean; retainShortfallPaise: number; benefitsAtRisk: unknown[] };
      }>(await call(app, 'GET', '/membership/status', { user }));
      expect(s.tier.code).toBe('GOLD');
      // D-72: price % and free tele-consults are applied by checkout / vet → LIVE.
      expect(s.tier.benefits.every((b) => b.availability === 'LIVE')).toBe(true);
      expect(s.nextTier.code).toBe('PLATINUM');
      expect(s.lapseWarning).toMatchObject({ show: true, retainShortfallPaise: GOLD });
      expect(s.lapseWarning.benefitsAtRisk).toHaveLength(2);

      await Promise.all(Array.from({ length: 10 }, () => membership().noticeDue()));
      expect(await events('membership.lapse_warning.v1', user)).toBe(1);

      const reminders = await Promise.all(
        Array.from({ length: 10 }, () =>
          call(app, 'POST', '/membership/lapse-reminder', { user, payload: { days: 1 } }),
        ),
      );
      const at = new Set(
        reminders
          .filter((r) => r.statusCode === 200)
          .map((r) => data<{ remindAt: string }>(r).remindAt),
      );
      expect(at.size).toBe(1);
      await db().membershipAccount.update({
        where: { userId: user },
        data: { remindAt: new Date(Date.now() - 1_000) },
      });
      await Promise.all(Array.from({ length: 10 }, () => membership().remindDue()));
      expect(await events('membership.lapse_warning.v1', user)).toBe(2);
    } finally {
      await setSetting('membershipLaunched', false);
    }
  });

  it('backfill: one run (R19), resumes at its cursor, same spend as the live event (R18)', async () => {
    await publish();
    const user = customer();
    const live = randomUUID();
    const refundBefore = randomUUID();
    // The live event arrived first (refund before delivery already inside netPaid).
    await delivered(user, 9_000, { orderId: live, refundedPaise: 1_000, daysAgo: 20 });
    const fact = (
      orderId: string,
      paid: number,
      refunds: { refundId: string; amountPaise: number }[],
    ) => ({
      orderId,
      orderNo: `ORD-${orderId.slice(0, 8)}`,
      userId: user,
      placedAt: new Date(Date.now() - 40 * DAY).toISOString(),
      deliveredAt: new Date(Date.now() - 30 * DAY).toISOString(),
      paidPaise: paid,
      refundedPaise: refunds.reduce((s, r) => s + r.amountPaise, 0),
      refunds: refunds.map((r) => ({ ...r, at: new Date(Date.now() - 35 * DAY).toISOString() })),
    });
    loyalty.pages = [
      {
        facts: [fact(live, 10_000, [{ refundId: refundBefore, amountPaise: 1_000 }])],
        nextCursor: '1',
      },
      { facts: [fact(randomUUID(), 20_000, [])], nextCursor: null },
    ];
    const admin = maker();
    const starts = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', '/admin/membership/backfill', {
          user: admin,
          payload: { reason: 'launch' },
        }),
      ),
    );
    expect(starts.filter((r) => r.statusCode === 200)).toHaveLength(1);

    loyalty.cursors.length = 0;
    loyalty.down = false;
    const original = loyalty.loyaltyFacts.bind(loyalty);
    let calls = 0;
    loyalty.loyaltyFacts = (from, cursor) => {
      calls += 1;
      return calls === 2 ? Promise.reject(new Error('order-service down')) : original(from, cursor);
    };
    await expect(membership().runBackfill()).rejects.toThrow();
    expect((await membership().backfillStatus())?.status).toBe('RUNNING');
    await membership().runBackfill();
    loyalty.loyaltyFacts = original;
    expect(loyalty.cursors).toEqual([null, '1']);
    expect((await membership().backfillStatus())?.status).toBe('DONE');
    const again = await call(app, 'POST', '/admin/membership/backfill', {
      user: admin,
      payload: { reason: 'again' },
    });
    expect(errorOf(again).details?.reason).toBe('BACKFILL_DONE');

    await membership().evaluateUser(user);
    // live: 9,000 counted once (the backfill's refund id is the one inside netPaid) + 20,000.
    expect((await spendOf(user)).settledPaise).toBe(29_000);
    await refunded(live, 2_000);
    expect((await spendOf(user)).settledPaise).toBe(27_000);
  });

  it('user.deleted → CLOSED (terminal, silent); later events never reopen it', async () => {
    await publish();
    const user = customer();
    await delivered(user, GOLD + 1_000);
    await membership().evaluateUser(user);
    await deliverLoyalty(app, 'user.deleted.v1', { userId: user, deletedByUserId: null });
    expect((await account(user))?.status).toBe('CLOSED');
    const last = (await history(user)).at(-1);
    expect(last).toMatchObject({ kind: 'CLOSED', silent: true });
    await delivered(user, PLATINUM);
    expect(await membership().evaluateUser(user)).toBeNull();
    expect((await account(user))?.status).toBe('CLOSED');
  });

  it('a version scheduled for later takes over at effectiveFrom (R17)', async () => {
    const before = await publish();
    const programs = app.diContainer.resolve('membershipProgramsService');
    expect((await programs.active())?.id).toBe(before);
    const later = await publish(30, new Date(Date.now() + 2_500).toISOString());
    expect((await programs.active())?.id).toBe(before);
    await new Promise((r) => setTimeout(r, 2_700));
    expect((await programs.active())?.id).toBe(later);
    await membership().evaluateDue();
    expect(
      (await db().membershipRun.findFirst({ where: { kind: 'VERSION_SWITCH', scope: later } }))
        ?.status,
    ).toBe('DONE');
  });

  it('publish ×10 on one draft (double clicks, two admins) → 1 PUBLISHED, 9 × 409 NOT_DRAFT', async () => {
    await db().membershipProgramVersion.updateMany({
      where: { status: 'DRAFT' },
      data: { status: 'DISCARDED' },
    });
    const created = await call(app, 'POST', '/admin/membership/programs', {
      user: maker(),
      payload: tiers(),
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = data<{ id: string }>(created).id;
    const [a, b] = [checker(), checker()];
    const res = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        call(app, 'POST', `/admin/membership/programs/${id}/publish`, {
          user: i % 2 === 0 ? a : b,
          payload: { reason: 'approve the tiers' },
        }),
      ),
    );
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(res.filter((r) => errorOf(r).details?.reason === 'NOT_DRAFT')).toHaveLength(9);
    expect((await db().membershipProgramVersion.findUniqueOrThrow({ where: { id } })).status).toBe(
      'PUBLISHED',
    );
  });

  it('admin reads: accounts newest first by tier / status (listed columns), detail, stats maps, programs by status', async () => {
    await publish();
    const users = [customer(), customer(), customer()] as const;
    await delivered(users[0], GOLD + 1_000);
    await delivered(users[1], GOLD + 2_000);
    await delivered(users[2], 1_000);
    for (const u of users) await membership().evaluateUser(u);
    const viewer = staff('wallet.view');
    const page = async (q: string) => {
      const res = await call(app, 'GET', `/admin/membership/accounts?${q}`, { user: viewer });
      expect(res.statusCode, res.body).toBe(200);
      return res.json<{ data: Record<string, unknown>[]; meta: { nextCursor: string | null } }>();
    };

    const gold = (await page('tierCode=GOLD&limit=100')).data;
    expect(gold.every((a) => a.tierCode === 'GOLD')).toBe(true);
    const ids = gold.map((a) => String(a.id));
    expect([...ids].sort().reverse()).toEqual(ids);
    expect(gold.slice(0, 2).map((a) => a.userId)).toEqual([users[1], users[0]]);
    expect(Object.keys(gold[0] ?? {}).sort()).toEqual([
      'createdAt',
      'graceUntil',
      'id',
      'status',
      'tierCode',
      'tierSince',
      'updatedAt',
      'userId',
      'validUntil',
      'version',
    ]);
    // Cursor pages of one row walk the same rows, no gap, no repeat.
    const walked: unknown[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 3; i += 1) {
      const p = await page(`tierCode=GOLD&limit=1${cursor === null ? '' : `&cursor=${cursor}`}`);
      walked.push(...p.data.map((a) => a.id));
      cursor = p.meta.nextCursor;
    }
    expect(walked).toEqual(ids.slice(0, 3));
    expect((await page('status=ACTIVE&limit=20')).data.every((a) => a.status === 'ACTIVE')).toBe(
      true,
    );

    const detail = data(
      await call(app, 'GET', `/admin/membership/accounts/${users[0]}`, { user: viewer }),
    );
    expect(Object.keys(detail).sort()).toEqual([
      'account',
      'history',
      'retainShortfallPaise',
      'spend',
      'usage',
    ]);
    expect(detail).toMatchObject({
      account: { userId: users[0], tierCode: 'GOLD' },
      spend: { settledPaise: GOLD + 1_000 },
    });
    expect((detail.history as unknown[]).length).toBeGreaterThan(0);

    const stats = data<{
      total: number;
      byTier: Record<string, number>;
      byStatus: Record<string, number>;
      accounts: { count: number }[];
      unevaluatedFacts: number;
    }>(await call(app, 'GET', '/admin/membership/stats', { user: viewer }));
    expect(stats).not.toHaveProperty('facts');
    const sum = (m: Record<string, number>) => Object.values(m).reduce((s, n) => s + n, 0);
    expect(stats.total).toBe(stats.accounts.reduce((s, a) => s + a.count, 0));
    expect(sum(stats.byTier)).toBe(stats.total);
    expect(sum(stats.byStatus)).toBe(stats.total);
    expect(stats.byTier.GOLD).toBeGreaterThanOrEqual(2);

    const draft = await call(app, 'POST', '/admin/membership/programs', {
      user: maker(),
      payload: tiers(),
    });
    expect(draft.statusCode, draft.body).toBe(201);
    const list = async (status: string) =>
      data<{ id: string; status: string }[]>(
        await call(app, 'GET', `/admin/membership/programs?status=${status}`, { user: viewer }),
      );
    expect((await list('DRAFT')).map((p) => p.id)).toEqual([data<{ id: string }>(draft).id]);
    const published = await list('PUBLISHED');
    expect(published.length).toBeGreaterThan(0);
    expect(published.every((p) => p.status === 'PUBLISHED')).toBe(true);
    expect(
      (await call(app, 'GET', '/admin/membership/programs?status=NOPE', { user: viewer }))
        .statusCode,
    ).toBe(422);
  });
});
