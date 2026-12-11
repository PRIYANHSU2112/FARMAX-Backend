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
  mandal,
  productId,
  readyCreative,
  run,
  variantId,
} from './fixtures.js';
import {
  DB_URL,
  adReceipt,
  buildTestApp,
  call,
  data,
  reasonOf,
  staff,
  vendorUser,
} from './harness.js';

interface Booking {
  id: string;
  status: string;
  version: number;
  needsClinical: boolean;
  creativeId: string | null;
  creativeVersion: number | null;
  money: { total: string; totalPaise: number };
  audience: { seatMandals: string[] };
  review: {
    slaDueAt: string | null;
    authorizedBy: string | null;
    validatedBy: string | null;
    returnCodes: string[];
  };
  documents?: { kind: string; total: string }[];
  refunds?: { reason: string; status: string; amount: string }[];
}
interface Creative {
  id: string;
  version: number;
  status: string;
  needsClinical: boolean;
  precheck: { check: string; passed: boolean; code: string | null; fix: string | null }[];
}

describe.skipIf(DB_URL === undefined)('ads creatives and review gates (Postgres)', () => {
  let app: FastifyInstance;
  const adOps = staff('ads.view', 'ads.configure', 'ads.authorize');
  const validator = staff('ads.view', 'ads.validate');
  const clinical = staff('ads.view', 'ads.clinical_review');
  const allGates = staff('ads.view', 'ads.authorize', 'ads.validate', 'ads.clinical_review');
  let vendor: string;
  let n = 0;
  const day = (d: number) => addDays(istDay(), d);

  const newAdvertiser = async (licences: object[] = []) => {
    const res = await call(app, 'POST', '/admin/ads/advertisers', {
      user: adOps,
      payload: {
        name: `IT review ${run} ${String((n += 1))}`,
        legalName: `IT Review ${run} ${String(n)} Private Limited`,
        stateCode: 'AP',
        billingAddress: {
          line1: 'Plot 7',
          city: 'Eluru',
          pinCode: '534001',
          state: 'Andhra Pradesh',
        },
        licences,
        brandIds: [brandId],
        kycVerified: true,
      },
    });
    expect(res.statusCode).toBe(201);
    const id = data<{ id: string }>(res).id;
    return vendorUser({ [id]: ['vendor_ads.view', 'vendor_ads.manage'] });
  };

  const topUp = async (user: string) => {
    const started = await call(app, 'POST', '/vendor/ads/wallet/topups', {
      user,
      key: KEY(),
      payload: { amount: '99000' },
    });
    const id = data<{ id: string }>(started).id;
    await call(app, 'POST', `/vendor/ads/wallet/topups/${id}/verify`, {
      user,
      key: KEY(),
      payload: SIGNED,
    });
  };

  /** Draft → creative → hold → pay from the wallet (or Razorpay, verified). */
  const paidBooking = async (
    opts: { user?: string; headline?: string; method?: 'WALLET' | 'RAZORPAY' } = {},
  ): Promise<Booking> => {
    const user = opts.user ?? vendor;
    const created = await call(app, 'POST', '/vendor/ads/bookings', {
      user,
      key: KEY(),
      payload: { campaignName: `IT ${run}`, objective: 'PRODUCT_PROMOTION', productId, variantId },
    });
    const b = data<Booking>(created);
    const patched = await call(app, 'PATCH', `/vendor/ads/bookings/${b.id}`, {
      user,
      key: KEY(),
      payload: {
        expectedVersion: b.version,
        audience: { mandalKeys: [mandal(`rv${String((n += 1))}`)] },
        placementCode: 'P4_FEED_CARD',
        days: [day(20), day(21)],
        creativeId: await readyCreative(app, user, opts.headline),
      },
    });
    expect(patched.statusCode).toBe(200);
    expect(
      (await call(app, 'POST', `/vendor/ads/bookings/${b.id}/hold`, { user, key: KEY() }))
        .statusCode,
    ).toBe(200);
    const paid = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/pay`, {
      user,
      key: KEY(),
      payload: { method: opts.method ?? 'WALLET' },
    });
    expect(paid.statusCode).toBe(200);
    if (opts.method === 'RAZORPAY')
      await call(app, 'POST', `/vendor/ads/bookings/${b.id}/pay/verify`, {
        user,
        key: KEY(),
        payload: SIGNED,
      });
    return detail(b.id);
  };

  const detail = async (id: string) =>
    data<Booking>(await call(app, 'GET', `/admin/ads/bookings/${id}`, { user: adOps }));

  const decide = (user: string, id: string, decision: string, payload: object) =>
    call(app, 'POST', `/admin/ads/bookings/${id}/${decision}`, { user, key: KEY(), payload });

  beforeAll(async () => {
    app = await buildTestApp(fakes);
    vendor = await newAdvertiser();
    await topUp(vendor);
  });

  afterAll(async () => {
    await app.close();
  });

  it('Studio: prechecks name the fixes; uploads need a signed receipt of the caller; READY when all pass', async () => {
    const created = await call(app, 'POST', '/vendor/ads/creatives', {
      user: vendor,
      key: KEY(),
      payload: {
        name: 'IT draft',
        source: 'STUDIO',
        format: 'IMAGE',
        productId,
        variantId,
        layers: { headline: 'Stops IBD outbreaks ₹120', cta: 'VIEW_PRODUCT', textBoxes: [] },
      },
    });
    expect(created.statusCode).toBe(201);
    const c = data<Creative>(created);
    expect(c.status).toBe('DRAFT');
    expect(c.needsClinical).toBe(true);
    expect(c.precheck.filter((p) => !p.passed).map((p) => p.code)).toEqual(['CV-05', 'CV-06']);

    const stranger = await call(app, 'PUT', `/vendor/ads/creatives/${c.id}/renditions`, {
      user: vendor,
      key: KEY(),
      payload: {
        expectedVersion: c.version,
        items: [
          {
            placementCode: 'P4_FEED_CARD',
            receipt: adReceipt(randomUUID(), { width: 1200, height: 1500 }),
          },
        ],
      },
    });
    expect(stranger.statusCode).toBe(422);

    const fixed = data<Creative>(
      await call(app, 'PUT', `/vendor/ads/creatives/${c.id}`, {
        user: vendor,
        key: KEY(),
        payload: {
          expectedVersion: c.version,
          layers: { headline: 'Aids protection against IBD', cta: 'VIEW_PRODUCT', textBoxes: [] },
        },
      }),
    );
    expect(fixed.status).toBe('READY');
    const wrong = data<Creative>(
      await call(app, 'PUT', `/vendor/ads/creatives/${c.id}/renditions`, {
        user: vendor,
        key: KEY(),
        payload: {
          expectedVersion: fixed.version,
          items: [
            {
              placementCode: 'P4_FEED_CARD',
              receipt: adReceipt(vendor, { width: 1080, height: 1080 }),
            },
          ],
        },
      }),
    );
    expect(wrong.status).toBe('DRAFT');
    expect(wrong.precheck.find((p) => p.check === 'RESOLUTION')?.code).toBe('CV-01');
    const stale = await call(app, 'PUT', `/vendor/ads/creatives/${c.id}`, {
      user: vendor,
      key: KEY(),
      payload: { expectedVersion: c.version, name: 'Stale edit' },
    });
    expect(reasonOf(stale)).toBe('VERSION_CONFLICT');
    // Another vendor never sees it.
    const other = await newAdvertiser();
    expect(
      (await call(app, 'GET', `/vendor/ads/creatives/${c.id}`, { user: other })).statusCode,
    ).toBe(404);
  });

  it('pay needs a READY creative with the placement size', async () => {
    const created = await call(app, 'POST', '/vendor/ads/bookings', {
      user: vendor,
      key: KEY(),
      payload: { campaignName: `IT ${run}`, objective: 'PRODUCT_PROMOTION', productId, variantId },
    });
    const b = data<Booking>(created);
    await call(app, 'PATCH', `/vendor/ads/bookings/${b.id}`, {
      user: vendor,
      key: KEY(),
      payload: {
        expectedVersion: b.version,
        audience: { mandalKeys: [mandal('nocreative')] },
        placementCode: 'P4_FEED_CARD',
        days: [day(20)],
      },
    });
    const held = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/hold`, {
      user: vendor,
      key: KEY(),
    });
    expect(
      held.json<{ error: { details: { problems: string[] } } }>().error.details.problems,
    ).toContain('NO_CREATIVE');
  });

  it('happy path: authorise → content approved by another person → SCHEDULED; the creative is frozen meanwhile', async () => {
    const b = await paidBooking();
    expect(b.status).toBe('PENDING_AUTHORIZATION');
    expect(b.review.slaDueAt).not.toBeNull();
    expect(b.creativeVersion).not.toBeNull();

    const frozen = await call(app, 'PUT', `/vendor/ads/creatives/${String(b.creativeId)}`, {
      user: vendor,
      key: KEY(),
      payload: { expectedVersion: b.creativeVersion, name: 'changed' },
    });
    expect(reasonOf(frozen)).toBe('CREATIVE_IN_USE');

    const queue = await call(app, 'GET', '/admin/ads/review-queue?gate=AUTHORIZATION&limit=100', {
      user: adOps,
    });
    expect(data<{ id: string }[]>(queue).some((x) => x.id === b.id)).toBe(true);
    expect(
      queue.json<{ meta: { counts: { AUTHORIZATION: { waiting: number } } } }>().meta.counts
        .AUTHORIZATION.waiting,
    ).toBeGreaterThan(0);

    expect(
      (await decide(validator, b.id, 'authorize', { expectedVersion: b.version })).statusCode,
    ).toBe(403);
    const authorized = await decide(allGates, b.id, 'authorize', { expectedVersion: b.version });
    expect(authorized.statusCode).toBe(200);
    const a = data<Booking>(authorized);
    expect(a.status).toBe('PENDING_VALIDATION');

    // The authoriser may not validate the same booking, and does not see it in the queue.
    const same = await decide(allGates, b.id, 'approve-content', { expectedVersion: a.version });
    expect(same.statusCode).toBe(403);
    expect(reasonOf(same)).toBe('SAME_PERSON');
    const theirQueue = await call(app, 'GET', '/admin/ads/review-queue?gate=VALIDATION&limit=100', {
      user: allGates,
    });
    expect(data<{ id: string }[]>(theirQueue).some((x) => x.id === b.id)).toBe(false);
    const review = data<{
      actions: { decision: string; allowed: boolean; reason: string | null }[];
    }>(await call(app, 'GET', `/admin/ads/bookings/${b.id}/review`, { user: allGates }));
    expect(review.actions.find((x) => x.decision === 'approve-content')).toMatchObject({
      allowed: false,
      reason: 'SAME_PERSON',
    });

    const approved = await decide(validator, b.id, 'approve-content', {
      expectedVersion: a.version,
    });
    expect(data<Booking>(approved).status).toBe('SCHEDULED');
    expect(data<Booking>(approved).review.slaDueAt).toBeNull();
    const today = istToday();
    for (const gate of ['AUTHORIZATION', 'VALIDATION']) {
      const sla = data<{ inSla: number; slaMinutes: number }>(
        await call(
          app,
          'GET',
          `/admin/ads/review-queue/sla?gate=${gate}&from=${today}&to=${today}`,
          {
            user: adOps,
          },
        ),
      );
      expect(sla.inSla).toBeGreaterThanOrEqual(1);
    }
    expect(
      (
        await call(app, 'GET', `/admin/ads/review-queue/sla?gate=NOPE&from=${today}&to=${today}`, {
          user: adOps,
        })
      ).statusCode,
    ).toBe(422);
  });

  it('clinical path: a disease claim goes to a third person', async () => {
    const b = await paidBooking({ headline: 'Aids protection against IBD (Gumboro)' });
    expect(b.needsClinical).toBe(true);
    const a = data<Booking>(await decide(adOps, b.id, 'authorize', { expectedVersion: b.version }));
    const v = data<Booking>(
      await decide(validator, b.id, 'approve-content', { expectedVersion: a.version }),
    );
    expect(v.status).toBe('PENDING_CLINICAL');
    expect(
      (await decide(validator, b.id, 'clinical-approve', { expectedVersion: v.version }))
        .statusCode,
    ).toBe(403);
    const done = await decide(clinical, b.id, 'clinical-approve', { expectedVersion: v.version });
    expect(data<Booking>(done).status).toBe('SCHEDULED');
  });

  it('return with codes → resubmit refused until the creative changes → back to validation', async () => {
    const b = await paidBooking({ headline: 'Aids protection for layer flocks' });
    const a = data<Booking>(await decide(adOps, b.id, 'authorize', { expectedVersion: b.version }));
    const noCodes = await decide(validator, b.id, 'return', {
      expectedVersion: a.version,
      note: 'Fix it',
    });
    expect(noCodes.statusCode).toBe(422);
    const returned = data<Booking>(
      await decide(validator, b.id, 'return', {
        expectedVersion: a.version,
        codes: ['CV-07'],
        note: 'Beyond the label',
        suggestedText: 'Aids protection against IBD',
      }),
    );
    expect(returned.status).toBe('RETURNED');
    expect(returned.review.returnCodes).toEqual(['CV-07']);

    const unchanged = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/resubmit`, {
      user: vendor,
      key: KEY(),
      payload: {},
    });
    expect(reasonOf(unchanged)).toBe('CREATIVE_UNCHANGED');
    // Now editable again (RETURNED does not freeze it).
    const c = data<Creative>(
      await call(app, 'GET', `/vendor/ads/creatives/${String(b.creativeId)}`, { user: vendor }),
    );
    expect(
      (
        await call(app, 'PUT', `/vendor/ads/creatives/${c.id}`, {
          user: vendor,
          key: KEY(),
          payload: {
            expectedVersion: c.version,
            layers: { headline: 'Supports layer flock health', cta: 'VIEW_PRODUCT', textBoxes: [] },
          },
        })
      ).statusCode,
    ).toBe(200);
    const back = await call(app, 'POST', `/vendor/ads/bookings/${b.id}/resubmit`, {
      user: vendor,
      key: KEY(),
      payload: {},
    });
    expect(data<Booking>(back).status).toBe('PENDING_VALIDATION');
    expect(data<Booking>(back).review.validatedBy).toBeNull();
    expect(data<Booking>(back).review.authorizedBy).toBe(adOps);
  });

  it('reject: codes + note; wallet payment back to wallet cash with a credit note, seats free again', async () => {
    const wallet = async () =>
      data<{ cashPaise: number }>(await call(app, 'GET', '/vendor/ads/wallet', { user: vendor }))
        .cashPaise;
    const before = await wallet();
    const b = await paidBooking({ headline: 'Aids protection for broiler flocks' });
    expect(await wallet()).toBe(before - b.money.totalPaise);
    const noKey = await call(app, 'POST', `/admin/ads/bookings/${b.id}/reject`, {
      user: adOps,
      payload: { expectedVersion: b.version, codes: ['AU-04'], note: 'Policy' },
    });
    expect(noKey.statusCode).toBe(422);
    const rejected = await decide(adOps, b.id, 'reject', {
      expectedVersion: b.version,
      codes: ['AU-04'],
      note: 'Not allowed on FarmX',
    });
    expect(data<Booking>(rejected).status).toBe('REJECTED');
    expect(await wallet()).toBe(before);
    const d = await detail(b.id);
    expect(d.documents?.find((x) => x.kind === 'CREDIT_NOTE')?.total).toBe(b.money.total);
    const seats = await app.diContainer.resolve('db').$queryRaw<{ taken: number }[]>`
      SELECT coalesce(sum("held" + "sold"), 0)::int AS "taken" FROM "ad_seats"
      WHERE "mandalKey" = ANY(${b.audience.seatMandals})`;
    expect(seats[0]?.taken).toBe(0);
  });

  it('reject a Razorpay booking: 100 % back to the card / UPI', async () => {
    const b = await paidBooking({
      method: 'RAZORPAY',
      headline: 'Aids protection for broiler flocks',
    });
    expect(b.status).toBe('PENDING_AUTHORIZATION');
    await decide(adOps, b.id, 'reject', {
      expectedVersion: b.version,
      codes: ['AU-03'],
      note: 'Not their product',
    });
    const d = await detail(b.id);
    expect(d.refunds).toEqual([
      expect.objectContaining({ reason: 'REJECTED', amount: b.money.total }),
    ]);
  });

  it('an expired licence blocks authorisation (409 with the failing check)', async () => {
    const user = await newAdvertiser([{ type: 'DRUG_LICENCE', number: 'AP/1', expiresOn: day(5) }]);
    await topUp(user);
    const b = await paidBooking({ user });
    const res = await decide(adOps, b.id, 'authorize', { expectedVersion: b.version });
    expect(reasonOf(res)).toBe('GATE_CHECKS_FAILED');
  });

  it('approve and return at once: exactly one decision', async () => {
    const b = await paidBooking({ headline: 'Aids protection for broiler flocks' });
    const a = data<Booking>(await decide(adOps, b.id, 'authorize', { expectedVersion: b.version }));
    const results = await Promise.all([
      decide(validator, b.id, 'approve-content', { expectedVersion: a.version }),
      decide(validator, b.id, 'return', {
        expectedVersion: a.version,
        codes: ['CV-10'],
        note: 'Blurry',
      }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  });

  it('SLA breach alerts once (late or double firing is a no-op)', async () => {
    const b = await paidBooking({ headline: 'Aids protection for broiler flocks' });
    const db = app.diContainer.resolve('db');
    await db.$executeRaw`UPDATE "ad_bookings" SET "slaDueAt" = ${new Date(Date.now() - 60_000)} WHERE "id" = ${b.id}::uuid`;
    const bookings = app.diContainer.resolve('bookingsService');
    await Promise.all([bookings.markSlaBreached(b.id), bookings.markSlaBreached(b.id)]);
    await bookings.slaSweep();
    const events = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS "n" FROM "outbox_events"
      WHERE "type" = 'ads.review_sla_breached.v1' AND "payload"->'data'->>'bookingId' = ${b.id}`;
    expect(events[0]?.n).toBe(1);
    expect((await detail(b.id)).version).toBe(b.version);
  });

  it('review words: added words apply at once; duplicates 409; removal needs a reason', async () => {
    const term = `zzbanned${run}`;
    const added = await call(app, 'POST', '/admin/ads/review-terms', {
      user: adOps,
      key: KEY(),
      payload: { kind: 'BANNED_WORD', term: term.toUpperCase() },
    });
    expect(added.statusCode).toBe(201);
    const dup = await call(app, 'POST', '/admin/ads/review-terms', {
      user: adOps,
      key: KEY(),
      payload: { kind: 'BANNED_WORD', term },
    });
    expect(dup.statusCode).toBe(409);
    const c = data<Creative>(
      await call(app, 'POST', '/vendor/ads/creatives', {
        user: vendor,
        key: KEY(),
        payload: {
          name: 'IT words',
          source: 'UPLOAD',
          format: 'IMAGE',
          layers: { headline: `Try ${term} today`, cta: 'SHOP_NOW', textBoxes: [] },
        },
      }),
    );
    expect(c.precheck.find((p) => p.check === 'BANNED_WORDS')?.passed).toBe(false);
    const id = data<{ id: string }>(added).id;
    expect(
      (
        await call(app, 'DELETE', `/admin/ads/review-terms/${id}`, {
          user: adOps,
          key: KEY(),
          payload: {},
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await call(app, 'DELETE', `/admin/ads/review-terms/${id}`, {
          user: adOps,
          key: KEY(),
          payload: { reason: 'Test word' },
        })
      ).statusCode,
    ).toBe(200);
  });
});
