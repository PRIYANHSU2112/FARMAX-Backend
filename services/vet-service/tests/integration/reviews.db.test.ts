import { randomUUID } from 'node:crypto';

import type { Database } from '@farmx/database/client';
import type { FastifyInstance } from 'fastify';
import type Joi from 'joi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ReviewSchema } from '../../src/features/reviews/index.js';
import { addDays, todayIst } from '../../src/middleware/http.js';
import { bookingKit, slotAt } from './booking-kit.js';
import { DB_URL, buildTestApp, call, data, errorOf, newProduct, staff } from './harness.js';

/**
 * D-63 phase 8 against Postgres: reviews (once per completed consult, ×5 parallel → 1, tags from
 * options, rating totals, preview, summary myRating, hide / unhide ×5 never drift) and reports
 * (vet performance, fee statement, antimicrobial use).
 */
const suite = DB_URL === undefined ? describe.skip : describe;

let app: FastifyInstance;
let db: Database;
const kit = bookingKit(() => app, 'Rev');
const moderator = staff(['vets.view', 'vets.manage']);

const conforms = (schema: Joi.Schema, value: unknown) => {
  const { error } = schema.validate(value, { allowUnknown: false });
  expect(error?.message).toBeUndefined();
};

suite('vet-service phase 8: reviews + reports (Postgres)', () => {
  let tag: string;

  beforeAll(async () => {
    app = await buildTestApp();
    db = app.diContainer.resolve('db');
    tag = `HELPFUL_${randomUUID().slice(0, 6).toUpperCase().replace(/-/g, 'X')}`;
    const res = await call(
      app,
      'POST',
      '/admin/vet/options',
      staff(['vets.view', 'vets.manage', 'vets.configure']),
      { kind: 'REVIEW_TAG', code: tag, label: 'Explained clearly' },
    );
    expect(res.statusCode).toBe(201);
  });
  afterAll(async () => {
    await kit.cleanup(db);
    await app.close();
  });

  const completed = async (v?: Awaited<ReturnType<typeof kit.listedVet>>) => {
    const vet = v ?? (await kit.listedVet());
    const who = await kit.farmerWithFlock();
    const id = await kit.booked(who, vet.vetId, slotAt(4, '10:00'));
    await kit.reslot(db, id, -5, 25);
    await call(app, 'POST', `/vet/doctor/consultations/${id}/start`, vet.doctor);
    expect(
      (await call(app, 'POST', `/vet/doctor/consultations/${id}/complete`, vet.doctor)).statusCode,
    ).toBe(200);
    return { ...vet, ...who, consultationId: id };
  };
  const totals = async (vetId: string) => {
    const v = await db.vet.findUniqueOrThrow({ where: { id: vetId } });
    return [v.ratingSum, v.ratingCount];
  };

  it('review once per completed consult (×5 parallel → 1); totals; preview, See all, summary myRating; bad tag / foreign → 422 / 404', async () => {
    const c = await completed();
    const url = `/vet/consultations/${c.consultationId}/review`;
    expect((await call(app, 'POST', url, c.f, { rating: 5, tags: ['NOPE_TAG'] })).statusCode).toBe(
      422,
    );
    const race = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(app, 'POST', url, c.f, { rating: 5, tags: [tag], comment: 'Saved my flock' }),
      ),
    );
    expect(race.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(
      race
        .filter((r) => r.statusCode === 409)
        .every((r) => errorOf(r).details?.reason === 'ALREADY_REVIEWED'),
    ).toBe(true);
    expect(await totals(c.vetId)).toEqual([5, 1]);

    const all = data<unknown[]>(
      await call(app, 'GET', `/vet/vets/${c.vetId}/reviews?limit=10`, c.f),
    );
    expect(all).toHaveLength(1);
    conforms(ReviewSchema, all[0]);
    expect(
      data<{ reviewsPreview: { text: string }[] }>(
        await call(app, 'GET', `/vet/vets/${c.vetId}`, c.f),
      ).reviewsPreview[0]?.text,
    ).toBe('Saved my flock');
    expect(
      data<{ myRating: number | null }>(
        await call(app, 'GET', `/vet/consultations/${c.consultationId}/summary`, c.f),
      ).myRating,
    ).toBe(5);
    expect(
      data<{ consultationId: string }[]>(
        await call(app, 'GET', '/vet/doctor/me/reviews?limit=10', c.doctor),
      ).map((r) => r.consultationId),
    ).toContain(c.consultationId);

    const foreign = await kit.farmerWithFlock();
    expect((await call(app, 'POST', url, foreign.f, { rating: 1 })).statusCode).toBe(404);
    const v2 = await kit.listedVet();
    const who = await kit.farmerWithFlock();
    const booked = await kit.booked(who, v2.vetId, slotAt(5, '10:00'));
    expect(
      errorOf(await call(app, 'POST', `/vet/consultations/${booked}/review`, who.f, { rating: 4 }))
        .details?.reason,
    ).toBe('NOT_COMPLETED');
  });

  it('hide / unhide ×5 parallel each → totals never drift; hidden review leaves lists', async () => {
    const c = await completed();
    const r = data<{ reviewId: string }>(
      await call(app, 'POST', `/vet/consultations/${c.consultationId}/review`, c.f, { rating: 3 }),
    );
    const c2 = await completed(c);
    await call(app, 'POST', `/vet/consultations/${c2.consultationId}/review`, c2.f, { rating: 5 });
    expect(await totals(c.vetId)).toEqual([8, 2]);
    const hides = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(app, 'POST', `/admin/vet/reviews/${r.reviewId}/hide`, moderator, {
          reason: 'Abusive language',
        }),
      ),
    );
    expect(hides.filter((h) => h.statusCode === 200)).toHaveLength(1);
    expect(await totals(c.vetId)).toEqual([5, 1]);
    expect(
      data<{ reviewId: string }[]>(
        await call(app, 'GET', `/vet/vets/${c.vetId}/reviews?limit=10`, c.f),
      ).map((x) => x.reviewId),
    ).not.toContain(r.reviewId);
    expect(
      data<{ reviewId: string }[]>(
        await call(
          app,
          'GET',
          `/admin/vet/reviews?vetId=${c.vetId}&hidden=true&limit=10`,
          moderator,
        ),
      ).map((x) => x.reviewId),
    ).toEqual([r.reviewId]);
    const unhides = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(app, 'POST', `/admin/vet/reviews/${r.reviewId}/unhide`, moderator),
      ),
    );
    expect(unhides.filter((h) => h.statusCode === 200)).toHaveLength(1);
    expect(await totals(c.vetId)).toEqual([8, 2]);
    expect(
      (
        await call(app, 'POST', `/admin/vet/reviews/${r.reviewId}/hide`, staff(['vets.view']), {
          reason: 'Abusive language',
        })
      ).statusCode,
    ).toBe(403);
  });

  it('reports: vet performance, fee statement, antimicrobial use; bad period → 422', async () => {
    const c = await completed();
    await call(app, 'POST', `/vet/consultations/${c.consultationId}/review`, c.f, { rating: 4 });
    const p = newProduct({ genericName: 'Enrofloxacin' });
    const draft = data<{ rxId: string; warnings: { type: string; lineNo: number | null }[] }>(
      await call(app, 'POST', '/vet/doctor/prescriptions', c.doctor, {
        farmId: c.farmId,
        consultationId: c.consultationId,
        provisionalDiagnosis: 'CRD',
        flocks: [{ flockId: c.flockId }],
        items: [
          {
            variantId: p.variantId,
            dose: '20',
            doseUnit: 'MG_PER_KG_PER_DAY',
            route: 'WATER',
            frequency: 'DAILY',
            durationDays: 5,
            avgWeightKg: '1.6',
          },
        ],
      }),
    );
    expect(
      (
        await call(app, 'POST', `/vet/doctor/prescriptions/${draft.rxId}/issue`, c.doctor, {
          acknowledgements: draft.warnings.map((w) => ({
            type: w.type,
            ...(w.lineNo === null ? {} : { lineNo: w.lineNo }),
            overrideReason: 'Clinically indicated',
          })),
        })
      ).statusCode,
    ).toBe(200);
    const from = addDays(todayIst(), -1);
    const to = todayIst();
    const perf = data<{
      vets: {
        vetId: string;
        completed: number;
        reviews: number;
        prescriptions: number;
        fees: string;
      }[];
    }>(
      await call(app, 'GET', `/admin/vet/reports/vet-performance?from=${from}&to=${to}`, moderator),
    );
    expect(perf.vets.find((v) => v.vetId === c.vetId)).toMatchObject({
      completed: 1,
      reviews: 1,
      prescriptions: 1,
    });
    // D-76 #62: aggregates need prescriptions.view held globally.
    const clinical = staff(['prescriptions.view']);
    const m = data<{ metrics: { key: string; value: number | null }[] }>(
      await call(app, 'GET', `/admin/vet/metrics?from=${from}&to=${to}`, clinical),
    ).metrics;
    const at = (k: string) => m.find((x) => x.key === k)?.value ?? 0;
    expect(at('consults')).toBeGreaterThanOrEqual(1);
    expect(at('prescriptions')).toBeGreaterThanOrEqual(1);
    expect(at('consultToRx')).toBeGreaterThan(0);
    const scoped = staff([], { [kit.node]: ['prescriptions.view'] });
    expect(
      (await call(app, 'GET', `/admin/vet/metrics?from=${from}&to=${to}`, scoped)).statusCode,
    ).toBe(403);
    const mine = data<{
      completed: number;
      reviews: number;
      overallRating: number | null;
      fees: string;
    }>(await call(app, 'GET', '/vet/doctor/me/stats', c.doctor));
    expect(mine).toMatchObject({ completed: 1, reviews: 1, overallRating: 4 });
    expect((await call(app, 'GET', '/vet/doctor/me/stats', c.f)).statusCode).toBe(403);
    const fee = data<{ consults: number; total: string; lines: { consultNo: string }[] }>(
      await call(
        app,
        'GET',
        `/admin/vet/reports/fee-statement?vetId=${c.vetId}&from=${from}&to=${to}`,
        moderator,
      ),
    );
    expect(fee.consults).toBe(1);
    expect(Number(fee.total)).toBeGreaterThan(0);
    const amr = data<{ totalRx: number; molecules: { molecule: string; rxCount: number }[] }>(
      await call(
        app,
        'GET',
        `/admin/vet/reports/antimicrobial-use?from=${from}&to=${to}`,
        moderator,
      ),
    );
    expect(amr.totalRx).toBeGreaterThanOrEqual(1);
    expect(amr.molecules.some((m) => m.molecule.includes('enrofloxacin'))).toBe(true);
    // A warehouse admin of another warehouse sees none of this vet (reports, fee statement, reviews).
    const elsewhere = staff([], { [randomUUID()]: ['vets.view', 'vets.manage', 'vets.labs'] });
    const own = staff([], { [kit.node]: ['vets.view', 'vets.manage'] });
    const seen = data<{ vets: { vetId: string }[] }>(
      await call(app, 'GET', `/admin/vet/reports/vet-performance?from=${from}&to=${to}`, own),
    );
    expect(seen.vets.map((v) => v.vetId)).toContain(c.vetId);
    const theirs = data<{ vets: { vetId: string }[] }>(
      await call(app, 'GET', `/admin/vet/reports/vet-performance?from=${from}&to=${to}`, elsewhere),
    );
    expect(theirs.vets.map((v) => v.vetId)).not.toContain(c.vetId);
    expect(
      (
        await call(
          app,
          'GET',
          `/admin/vet/reports/fee-statement?vetId=${c.vetId}&from=${from}&to=${to}`,
          elsewhere,
        )
      ).statusCode,
    ).toBe(404);
    expect(
      data<{ totalRx: number }>(
        await call(
          app,
          'GET',
          `/admin/vet/reports/antimicrobial-use?from=${from}&to=${to}`,
          elsewhere,
        ),
      ).totalRx,
    ).toBe(0);
    const review = await db.vetReview.findFirstOrThrow({ where: { vetId: c.vetId } });
    expect(
      (
        await call(app, 'POST', `/admin/vet/reviews/${review.id}/hide`, elsewhere, {
          reason: 'Not my vet',
        })
      ).statusCode,
    ).toBe(404);
    expect(
      data<unknown[]>(
        await call(app, 'GET', `/admin/vet/reviews?vetId=${c.vetId}&limit=10`, elsewhere),
      ),
    ).toEqual([]);
    expect(
      (await call(app, 'GET', '/admin/vet/dispense-exceptions?limit=5', elsewhere)).statusCode,
    ).toBe(403);
    expect((await call(app, 'GET', '/admin/vet/lab-bookings?limit=5', elsewhere)).statusCode).toBe(
      403,
    );
    expect(
      (
        await call(
          app,
          'GET',
          `/admin/vet/reports/vet-performance?from=${to}&to=${from}`,
          moderator,
        )
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await call(
          app,
          'GET',
          `/admin/vet/reports/fee-statement?vetId=${randomUUID()}&from=${from}&to=${to}`,
          moderator,
        )
      ).statusCode,
    ).toBe(404);
  });
});
