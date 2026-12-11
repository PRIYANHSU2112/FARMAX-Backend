import { istToday } from '@farmx/common/stats';
import { randomUUID } from 'node:crypto';

import type { Database } from '@farmx/database/client';
import type { FastifyInstance } from 'fastify';
import type Joi from 'joi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SummarySchema } from '../../src/features/clinical/index.js';
import {
  MedicalRecordSchema,
  RxCardSchema,
  RxDetailSchema,
} from '../../src/features/prescriptions/index.js';
import { bookingKit, slotAt } from './booking-kit.js';
import { DB_URL, buildTestApp, call, data, errorOf, farmer, newProduct, staff } from './harness.js';

/**
 * D-63 phase 5 against Postgres: notes (finalize → immutable, addenda), follow-ups, summary
 * (pending → final), prescriptions (quote = Figma 12.160 kg, warnings ack, signed issue, ×5 parallel
 * issue → 1, registration lapse, frozen columns / items by trigger, supersede, cancel, outcome),
 * farmer views + PDF + share → public verify, outside Rx (assign → countersign / reject), templates,
 * expiry job, context.rxId, IDOR.
 */
const suite = DB_URL === undefined ? describe.skip : describe;

let app: FastifyInstance;
let db: Database;
const kit = bookingKit(() => app, 'Rx');
const CONFIGURE = staff(['vets.view', 'vets.manage', 'vets.configure']);

const conforms = (schema: Joi.Schema, value: unknown) => {
  const { error } = schema.validate(value, { allowUnknown: false });
  expect(error?.message).toBeUndefined();
};

interface Rx {
  rxId: string;
  rxNo: string | null;
  status: string;
  items: { quantity: string }[];
  warnings: { type: string; lineNo: number | null; status: string }[];
  version: number;
}

suite('vet-service phase 5: clinical + prescriptions (Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    db = app.diContainer.resolve('db');
  });
  afterAll(async () => {
    await kit.cleanup(db);
    await app.close();
  });

  /** A consult that took place: booked → started → completed (optionally with follow-ups). */
  const completed = async (followUps?: unknown[]) => {
    const v = await kit.listedVet();
    const who = await kit.farmerWithFlock();
    const id = await kit.booked(who, v.vetId, slotAt(4, '10:00'));
    await kit.reslot(db, id, -5, 25);
    expect(
      (await call(app, 'POST', `/vet/doctor/consultations/${id}/start`, v.doctor)).statusCode,
    ).toBe(200);
    const done = await call(
      app,
      'POST',
      `/vet/doctor/consultations/${id}/complete`,
      v.doctor,
      followUps === undefined ? undefined : { followUps },
    );
    expect(done.statusCode).toBe(200);
    return { ...v, ...who, consultationId: id };
  };

  const draftBody = (
    c: { farmId: string; flockId: string; consultationId: string },
    variantId: string,
    over: Record<string, unknown> = {},
  ) => ({
    farmId: c.farmId,
    consultationId: c.consultationId,
    provisionalDiagnosis: 'Chronic respiratory disease (CRD)',
    flocks: [{ flockId: c.flockId }],
    items: [
      {
        variantId,
        dose: '20',
        doseUnit: 'MG_PER_KG_PER_DAY',
        route: 'WATER',
        frequency: 'DAILY',
        durationDays: 5,
        avgWeightKg: '1.6',
      },
    ],
    ...over,
  });

  const issued = async (c: Awaited<ReturnType<typeof completed>>, variantId: string) => {
    const d = data<Rx>(
      await call(app, 'POST', '/vet/doctor/prescriptions', c.doctor, draftBody(c, variantId)),
    );
    const res = await call(app, 'POST', `/vet/doctor/prescriptions/${d.rxId}/issue`, c.doctor, {
      acknowledgements: d.warnings.map((w) => ({
        type: w.type,
        ...(w.lineNo === null ? {} : { lineNo: w.lineNo }),
        overrideReason: 'Clinically indicated',
      })),
    });
    expect(res.statusCode).toBe(200);
    return data<Rx>(res);
  };

  it('notes: finalize only after completion; final notes are immutable (trigger); addenda; summary pending → final', async () => {
    const c = await completed([
      {
        type: 'FIELD_VISIT',
        status: 'CONDITIONAL',
        condition: 'If mortality > 1 % by Friday',
        dueDate: '2026-12-05',
      },
    ]);
    const notesUrl = `/vet/doctor/consultations/${c.consultationId}/notes`;
    const before = data<{ notesStatus: string; provisionalDiagnosis: string | null }>(
      await call(app, 'GET', `/vet/consultations/${c.consultationId}/summary`, c.f),
    );
    expect(before).toMatchObject({ notesStatus: 'PENDING', provisionalDiagnosis: null });
    expect(
      errorOf(await call(app, 'POST', `${notesUrl}/finalize`, c.doctor)).details?.issues,
    ).toBeDefined();
    const put = await call(
      app,
      'PUT',
      notesUrl,
      c.doctor,
      {
        history: 'Rales 3 days',
        provisionalDiagnosis: 'CRD',
        differentials: ['IB', 'ND'],
        advice: 'Improve ventilation',
      },
      { 'if-match': '0' },
    );
    expect(put.statusCode).toBe(200);
    expect(
      (await call(app, 'PUT', notesUrl, c.doctor, { advice: 'stale' }, { 'if-match': '0' }))
        .statusCode,
    ).toBe(409);
    expect((await call(app, 'POST', `${notesUrl}/finalize`, c.doctor)).statusCode).toBe(200);
    expect(
      errorOf(await call(app, 'PUT', notesUrl, c.doctor, { advice: 'late' }, { 'if-match': '2' }))
        .details?.reason,
    ).toBe('NOTES_FINALIZED');
    expect(
      (await call(app, 'POST', `${notesUrl}/addenda`, c.doctor, { text: 'Lab confirmed MG' }))
        .statusCode,
    ).toBe(200);
    await expect(
      db.$executeRawUnsafe(
        `UPDATE "vet_clinical_notes" SET "advice" = 'hack' WHERE "consultationId" = '${c.consultationId}'::uuid`,
      ),
    ).rejects.toThrow();
    const summary = data<{ notesStatus: string; nextSteps: { kind: string }[] }>(
      await call(app, 'GET', `/vet/consultations/${c.consultationId}/summary`, c.f),
    );
    conforms(SummarySchema, summary);
    expect(summary.notesStatus).toBe('FINAL');
    expect(summary.nextSteps.map((s) => s.kind)).toContain('FIELD_VISIT');
    const pdf = await call(app, 'GET', `/vet/consultations/${c.consultationId}/summary.pdf`, c.f);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('quote = Figma 12.160 kg; draft → issue needs warning acks; signed + frozen; RX_ISSUED card; ×5 parallel issue → 1', async () => {
    const c = await completed();
    const p = newProduct();
    const quote = data<{
      items: { prescribedQty: string; formula: string }[];
      treatedBirds: number;
    }>(
      await call(
        app,
        'POST',
        '/vet/doctor/prescriptions/quote',
        c.doctor,
        draftBody(c, p.variantId),
      ),
    );
    expect(quote.treatedBirds).toBe(15_200);
    expect(quote.items[0]?.prescribedQty).toBe('12.160');

    const first = await issued(c, p.variantId);
    expect(first.rxNo).toMatch(/^RX-\d{2}-\d{4,}$/);
    expect(
      await db.chatMessage.count({
        where: { cardType: 'RX_ISSUED', card: { path: ['rxId'], equals: first.rxId } },
      }),
    ).toBe(1);

    // A second Rx with the same molecule on the same flock → DUPLICATE_THERAPY must be acknowledged.
    const d2 = data<Rx>(
      await call(app, 'POST', '/vet/doctor/prescriptions', c.doctor, draftBody(c, p.variantId)),
    );
    expect(d2.warnings.map((w) => w.type)).toContain('DUPLICATE_THERAPY');
    const refused = await call(
      app,
      'POST',
      `/vet/doctor/prescriptions/${d2.rxId}/issue`,
      c.doctor,
      {},
    );
    expect(errorOf(refused).details?.reason).toBe('WARNINGS_UNACKNOWLEDGED');
    const acks = {
      acknowledgements: d2.warnings.map((w) => ({
        type: w.type,
        lineNo: w.lineNo ?? undefined,
        overrideReason: 'Escalation agreed',
      })),
    };
    const race = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(app, 'POST', `/vet/doctor/prescriptions/${d2.rxId}/issue`, c.doctor, acks),
      ),
    );
    expect(race.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(race.filter((r) => r.statusCode === 409)).toHaveLength(4);

    await expect(
      db.$executeRawUnsafe(
        `UPDATE "vet_prescriptions" SET "provisionalDiagnosis" = 'x' WHERE "id" = '${first.rxId}'::uuid`,
      ),
    ).rejects.toThrow();
    await expect(
      db.$executeRawUnsafe(
        `UPDATE "vet_rx_items" SET "durationDays" = 9 WHERE "rxId" = '${first.rxId}'::uuid`,
      ),
    ).rejects.toThrow();
    expect(
      await db.$executeRawUnsafe(
        `UPDATE "vet_prescriptions" SET "pdfKey" = 'rx/x.pdf' WHERE "id" = '${first.rxId}'::uuid`,
      ),
    ).toBe(1);
    const admin = data<{ signatureValid: boolean }>(
      await call(app, 'GET', `/admin/vet/prescriptions/${first.rxId}`, kit.admin),
    );
    expect(admin.signatureValid).toBe(true);
  });

  it('a lapsed registration cannot sign; no relationship → 404; missing weight / label withdrawal → 422', async () => {
    const c = await completed();
    const p = newProduct({ withdrawalEggDays: null });
    const bad = await call(
      app,
      'POST',
      '/vet/doctor/prescriptions',
      c.doctor,
      draftBody(c, p.variantId, {
        items: [
          {
            variantId: p.variantId,
            dose: '20',
            doseUnit: 'MG_PER_KG_PER_DAY',
            route: 'WATER',
            frequency: 'DAILY',
            durationDays: 5,
          },
        ],
      }),
    );
    const paths = (errorOf(bad).details?.issues as { path: string }[]).map((i) => i.path);
    expect(paths).toEqual(
      expect.arrayContaining(['body.items.0.withdrawalEggDays', 'body.items.0.avgWeightKg']),
    );
    const stranger = await kit.listedVet();
    const other = await call(
      app,
      'POST',
      '/vet/doctor/prescriptions',
      stranger.doctor,
      draftBody({ ...c, consultationId: undefined as never }, newProduct().variantId, {
        consultationId: undefined,
      }),
    );
    expect(other.statusCode).toBe(404);

    const d = data<Rx>(
      await call(
        app,
        'POST',
        '/vet/doctor/prescriptions',
        c.doctor,
        draftBody(c, newProduct().variantId),
      ),
    );
    await db.vet.update({
      where: { id: c.vetId },
      data: { registrationValidTill: new Date('2020-01-01') },
    });
    const res = await call(app, 'POST', `/vet/doctor/prescriptions/${d.rxId}/issue`, c.doctor, {});
    expect(errorOf(res).details?.reason).toBe('VET_CANNOT_PRESCRIBE');
    await db.vet.update({
      where: { id: c.vetId },
      data: { registrationValidTill: new Date('2030-12-31') },
    });
  });

  it('farmer views: list filters, RX detail, document, PDF, share → public verify, supersede, cancel, medical record, IDOR', async () => {
    const c = await completed();
    const rx = await issued(c, newProduct().variantId);
    const list = data<{ rxId: string }[]>(
      await call(app, 'GET', `/vet/prescriptions?farmId=${c.farmId}&filter=ANTIMICROBIAL`, c.f),
    );
    expect(list.map((r) => r.rxId)).toContain(rx.rxId);
    for (const card of list) conforms(RxCardSchema, card);
    conforms(RxDetailSchema, data(await call(app, 'GET', `/vet/prescriptions/${rx.rxId}`, c.f)));
    const doc = data<{ verifyUrl: string | null }>(
      await call(app, 'GET', `/vet/prescriptions/${rx.rxId}/document`, c.f),
    );
    expect(doc.verifyUrl).toMatch(/\/v1\/vet\/public\/rx\//);
    const pdf = await call(app, 'GET', `/vet/prescriptions/${rx.rxId}/pdf`, c.f);
    expect(pdf.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
    expect(pdf.headers.etag).toContain('rx-');

    const share = data<{ url: string }>(
      await call(app, 'POST', `/vet/prescriptions/${rx.rxId}/share`, c.f),
    );
    const token = share.url.split('/').at(-1) ?? '';
    const pub = data<{ valid: boolean; signatureValid: boolean; status: string }>(
      await call(app, 'GET', `/vet/public/rx/${token}`, null),
    );
    expect(pub).toMatchObject({ valid: true, signatureValid: true, status: 'ACTIVE' });
    expect((await call(app, 'GET', `/vet/public/rx/${token.slice(0, -1)}x`, null)).statusCode).toBe(
      404,
    );

    const other = farmer();
    expect((await call(app, 'GET', `/vet/prescriptions/${rx.rxId}`, other)).statusCode).toBe(404);
    expect((await call(app, 'GET', `/vet/prescriptions/${rx.rxId}/pdf`, other)).statusCode).toBe(
      404,
    );

    const copy = data<Rx>(
      await call(app, 'POST', `/vet/doctor/prescriptions/${rx.rxId}/supersede`, c.doctor, {
        reason: 'Dose correction',
      }),
    );
    expect(copy.status).toBe('DRAFT');
    const reissued = await call(
      app,
      'POST',
      `/vet/doctor/prescriptions/${copy.rxId}/issue`,
      c.doctor,
      {
        acknowledgements: copy.warnings.map((w) => ({
          type: w.type,
          lineNo: w.lineNo ?? undefined,
          overrideReason: 'Replaces the old Rx',
        })),
      },
    );
    expect(reissued.statusCode).toBe(200);
    expect((await db.prescription.findUniqueOrThrow({ where: { id: rx.rxId } })).status).toBe(
      'SUPERSEDED',
    );
    expect(
      data<{ valid: boolean; status: string }>(
        await call(app, 'GET', `/vet/public/rx/${token}`, null),
      ),
    ).toMatchObject({ valid: false, status: 'SUPERSEDED' });

    expect(
      (
        await call(
          app,
          'PUT',
          `/vet/doctor/prescriptions/${copy.rxId}/outcome`,
          c.doctor,
          {
            recoveryRatePct: '96.5',
            mortalityStoppedDay: 3,
            clearanceCertifiedOn: '2026-12-10',
            clearanceText: 'Cleared',
          },
          { 'if-match': '0' },
        )
      ).statusCode,
    ).toBe(200);
    conforms(
      MedicalRecordSchema,
      data(await call(app, 'GET', `/vet/prescriptions/${copy.rxId}/medical-record`, c.f)),
    );
    expect(
      (
        await call(app, 'POST', `/vet/doctor/prescriptions/${copy.rxId}/cancel`, c.doctor, {
          reason: 'Course stopped',
        })
      ).statusCode,
    ).toBe(200);
    expect((await db.prescription.findUniqueOrThrow({ where: { id: copy.rxId } })).status).toBe(
      'CANCELLED',
    );
    const review = data<{ prefill: { context: { rxId: string } } }>(
      await call(app, 'POST', `/vet/prescriptions/${copy.rxId}/review-request`, c.f),
    );
    expect(review.prefill.context.rxId).toBe(copy.rxId);
  });

  it('outside Rx: upload → assign → countersign (a normal Rx) / reject; templates; expiry job; context.rxId', async () => {
    const c = await completed();
    const up = await call(app, 'POST', '/vet/outside-prescriptions', c.f, {
      farmId: c.farmId,
      files: ['photo.sig'],
      note: 'From local vet',
    });
    expect(up.statusCode).toBe(201);
    const o = data<{ outsideRxId: string }>(up);
    expect(
      (
        await call(
          app,
          'POST',
          `/admin/vet/outside-prescriptions/${o.outsideRxId}/assign`,
          kit.admin,
          { reviewerVetId: c.vetId },
        )
      ).statusCode,
    ).toBe(200);
    const mine = data<{ outsideRxId: string }[]>(
      await call(app, 'GET', '/vet/doctor/outside-prescriptions?status=UNDER_REVIEW', c.doctor),
    );
    expect(mine.map((x) => x.outsideRxId)).toContain(o.outsideRxId);
    const body: Record<string, unknown> = { ...draftBody(c, newProduct().variantId) };
    delete body.farmId;
    const cs = await call(
      app,
      'POST',
      `/vet/doctor/outside-prescriptions/${o.outsideRxId}/countersign`,
      c.doctor,
      { ...body, consultationId: undefined },
    );
    expect(cs.statusCode).toBe(200);
    const signed = await db.outsidePrescription.findUniqueOrThrow({ where: { id: o.outsideRxId } });
    expect(signed.status).toBe('COUNTERSIGNED');
    expect(
      (await db.prescription.findUniqueOrThrow({ where: { id: signed.rxId ?? '' } })).source,
    ).toBe('OUTSIDE_COUNTERSIGNED');

    {
      const day = istToday();
      const sla = data<{ entered: number; inSla: number; open: number }>(
        await call(
          app,
          'GET',
          `/admin/vet/outside-prescriptions/sla?from=${day}&to=${day}`,
          kit.admin,
        ),
      );
      expect(sla.inSla).toBeGreaterThanOrEqual(1);
    }
    const o2 = data<{ outsideRxId: string }>(
      await call(app, 'POST', '/vet/outside-prescriptions', c.f, {
        farmId: c.farmId,
        files: ['photo2.sig'],
      }),
    );
    await call(
      app,
      'POST',
      `/admin/vet/outside-prescriptions/${o2.outsideRxId}/assign`,
      kit.admin,
      { reviewerVetId: c.vetId },
    );
    expect(
      (
        await call(
          app,
          'POST',
          `/vet/doctor/outside-prescriptions/${o2.outsideRxId}/reject`,
          c.doctor,
          { reason: 'Illegible scan' },
        )
      ).statusCode,
    ).toBe(200);

    const t = await call(app, 'POST', '/admin/vet/rx-templates', CONFIGURE, {
      name: `CRD water ${randomUUID().slice(0, 4)}`,
      diseaseCode: 'CRD',
      items: [
        {
          variantId: newProduct().variantId,
          dose: '20',
          doseUnit: 'MG_PER_KG_PER_DAY',
          route: 'WATER',
          frequency: 'DAILY',
          durationDays: 5,
        },
      ],
    });
    expect(t.statusCode).toBe(201);
    expect(
      (
        await call(app, 'POST', '/admin/vet/rx-templates', staff(['vets.view', 'vets.manage']), {
          name: 'Not allowed',
          items: [
            {
              variantId: newProduct().variantId,
              dose: '1',
              doseUnit: 'DOSE_PER_BIRD',
              route: 'ORAL',
              frequency: 'ONCE',
              durationDays: 1,
            },
          ],
        })
      ).statusCode,
    ).toBe(403);
    const templates = data<{ templateId: string }[]>(
      await call(app, 'GET', '/vet/doctor/rx-templates', c.doctor),
    );
    expect(templates.map((x) => x.templateId)).toContain(
      data<{ templateId: string }>(t).templateId,
    );

    const rx = await issued(
      c,
      newProduct({
        ingredients: [
          { name: 'Tylosin', strength: '1000', unit: 'MG', perQuantity: '1', perUnit: 'G' },
        ],
      }).variantId,
    );
    const hold = await call(
      app,
      'POST',
      '/vet/consultations/holds',
      c.f,
      {
        farmId: c.farmId,
        vetId: c.vetId,
        mode: 'CHAT',
        slotStart: slotAt(9, '09:00'),
        context: { rxId: rx.rxId },
      },
      { 'idempotency-key': `h-${randomUUID()}` },
    );
    expect(hold.statusCode).toBe(201);
    const outsider = await kit.farmerWithFlock();
    const foreign = await call(
      app,
      'POST',
      '/vet/consultations/holds',
      outsider.f,
      {
        farmId: outsider.farmId,
        vetId: c.vetId,
        mode: 'CHAT',
        slotStart: slotAt(9, '09:30'),
        context: { rxId: rx.rxId },
      },
      { 'idempotency-key': `h-${randomUUID()}` },
    );
    expect(foreign.statusCode).toBe(404);

    await db.$executeRawUnsafe(
      `ALTER TABLE "vet_prescriptions" DISABLE TRIGGER "vet_prescriptions_guard"`,
    );
    await db.prescription.update({
      where: { id: rx.rxId },
      data: { validTill: new Date('2020-01-01') },
    });
    await db.$executeRawUnsafe(
      `ALTER TABLE "vet_prescriptions" ENABLE TRIGGER "vet_prescriptions_guard"`,
    );
    const out = await app.diContainer.resolve('prescriptionsService').expireDue();
    expect(out.expired).toBeGreaterThanOrEqual(1);
    expect((await db.prescription.findUniqueOrThrow({ where: { id: rx.rxId } })).status).toBe(
      'EXPIRED',
    );
  });

  it('workspace + patients: own consult only; patient record within the window', async () => {
    const c = await completed();
    const ws = data<{ farm: { farmId: string }; flock: unknown; trend: unknown }>(
      await call(app, 'GET', `/vet/doctor/consultations/${c.consultationId}/workspace`, c.doctor),
    );
    expect(ws.farm.farmId).toBe(c.farmId);
    expect(ws.flock).not.toBeNull();
    const patients = data<{ farmId: string }[]>(
      await call(app, 'GET', '/vet/doctor/patients', c.doctor),
    );
    expect(patients.map((p) => p.farmId)).toContain(c.farmId);
    expect((await call(app, 'GET', `/vet/doctor/patients/${c.farmId}`, c.doctor)).statusCode).toBe(
      200,
    );
    const stranger = await kit.listedVet();
    expect(
      (await call(app, 'GET', `/vet/doctor/patients/${c.farmId}`, stranger.doctor)).statusCode,
    ).toBe(404);
    expect(
      (
        await call(
          app,
          'GET',
          `/vet/doctor/consultations/${c.consultationId}/workspace`,
          stranger.doctor,
        )
      ).statusCode,
    ).toBe(404);
  });
});
