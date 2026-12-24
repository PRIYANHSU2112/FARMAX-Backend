import { randomUUID } from 'node:crypto';

import type { RunInTransaction, Tx } from '@farmx/database';
import type { Database } from '@farmx/database/client';
import type { FastifyInstance } from 'fastify';
import type Joi from 'joi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LabBookingSchema, MyTestsSchema } from '../../src/features/labs/index.js';
import { bookingKit, slotAt } from './booking-kit.js';
import { DB_URL, booksOf, buildTestApp, call, data, errorOf, payments, staff } from './harness.js';

/**
 * D-63 phase 7 against Postgres: admin catalog (labs, categories, tests, slots), farmer catalog +
 * slots, booking ×5 on a 3-place slot → 3 (idempotent replay), payment captured / timeout (place
 * given back once) / late capture (free → booked, full → refund), tracking (accession), results
 * maker ≠ checker, READY → COMPLETED on view, PDF, vet request → consent (approve / decline /
 * expiry), cancel with refund, capacity never below booked, IDOR.
 */
const suite = DB_URL === undefined ? describe.skip : describe;

let app: FastifyInstance;
let db: Database;
let tx: RunInTransaction;
const kit = bookingKit(() => app, 'Lab');
const maker = staff(['vets.labs']);
const checker = staff(['vets.labs']);

const conforms = (schema: Joi.Schema, value: unknown) => {
  const { error } = schema.validate(value, { allowUnknown: false });
  expect(error?.message).toBeUndefined();
};

suite('vet-service phase 7: labs (Postgres)', () => {
  let labId: string;
  let limitTest: string;
  let titreTest: string;
  let catCode: string;

  beforeAll(async () => {
    app = await buildTestApp();
    db = app.diContainer.resolve('db');
    tx = app.diContainer.resolve('runInTransaction');
    labId = data<{ labId: string }>(
      await call(app, 'POST', '/admin/vet/labs', maker, {
        name: `Godavari Vet Lab ${randomUUID().slice(0, 4)}`,
        address: 'Bhimavaram, West Godavari',
      }),
    ).labId;
    catCode = `FEED_${randomUUID().slice(0, 6).toUpperCase().replace(/-/g, '')}`;
    const cat = data<{ categoryId: string }>(
      await call(app, 'POST', '/admin/vet/lab-categories', maker, {
        code: catCode,
        name: 'Feed Aflatoxin',
      }),
    );
    limitTest = data<{ testId: string }>(
      await call(app, 'POST', '/admin/vet/lab-tests', maker, {
        labId,
        categoryId: cat.categoryId,
        name: 'Aflatoxin B1 in feed',
        sampleType: 'FEED',
        price: '650.00',
        tatDays: 2,
        sampleGuide: '500 g feed from 5 bags',
        resultTemplate: 'LIMIT_PASS_FAIL',
        resultConfig: { limit: 20, unit: 'ppb' },
      }),
    ).testId;
    titreTest = data<{ testId: string }>(
      await call(app, 'POST', '/admin/vet/lab-tests', maker, {
        labId,
        categoryId: cat.categoryId,
        name: 'ND HI titre',
        sampleType: 'BLOOD_SERUM',
        price: '900.00',
        tatDays: 3,
        sampleGuide: '2 ml serum from 10 birds',
        pickupInstructions: 'Keep the serum chilled at 4 °C',
        resultTemplate: 'TITRE_DISTRIBUTION',
        resultConfig: {
          target: 7,
          bands: [
            { min: 7, label: 'Protective antibody' },
            { min: 0, label: 'Low' },
          ],
        },
      }),
    ).testId;
  });
  afterAll(async () => {
    await db.labPickupSlot.updateMany({ where: { labId }, data: { active: false } });
    await kit.cleanup(db);
    await app.close();
  });

  const labs = () => app.diContainer.resolve('labsService');
  const newSlot = async (capacity: number, hoursAhead = 30) => {
    const startsAt = new Date(
      Date.now() + hoursAhead * 3_600_000 + Math.floor(Math.random() * 600) * 60_000,
    );
    return data<{ slotId: string }>(
      await call(app, 'POST', '/admin/vet/pickup-slots', maker, {
        labId,
        startsAt: startsAt.toISOString(),
        endsAt: new Date(startsAt.getTime() + 7_200_000).toISOString(),
        capacity,
      }),
    ).slotId;
  };
  const book = (
    who: { f: string; farmId: string; flockId: string },
    slotId: string,
    testIds = [limitTest],
    key = randomUUID(),
  ) =>
    call(
      app,
      'POST',
      '/vet/labs/bookings',
      who.f,
      { farmId: who.farmId, flockId: who.flockId, testIds, pickupSlotId: slotId },
      { 'idempotency-key': key },
    );
  const captured = (bookingId: string) => {
    const p = payments.created.get(bookingId);
    return tx((t: Tx) =>
      labs().onCaptured(
        t,
        {
          paymentId: p?.paymentId ?? randomUUID(),
          paymentNo: 'TXN-1',
          referenceType: 'LAB_BOOKING',
          referenceId: bookingId,
          userId: randomUUID(),
          amountPaise: p?.amountPaise ?? 0,
          expectedPaise: p?.amountPaise ?? 0,
          currency: 'INR',
        } as never,
        randomUUID(),
      ),
    );
  };
  const booked = async (slotId: string) =>
    (await db.labPickupSlot.findUniqueOrThrow({ where: { id: slotId } })).booked;
  const status = async (id: string) =>
    (await db.labBooking.findUniqueOrThrow({ where: { id } })).status;

  it('catalog: categories, catalog by code + search, test details, slots of the farm; capacity never below booked', async () => {
    const who = await kit.farmerWithFlock();
    expect(
      data<{ code: string }[]>(await call(app, 'GET', '/vet/labs/categories', who.f)).map(
        (c) => c.code,
      ),
    ).toContain(catCode);
    const cat = data<{ testId: string; price: string }[]>(
      await call(app, 'GET', `/vet/labs/catalog?category=${catCode}&limit=20`, who.f),
    );
    expect(cat.map((t) => t.testId).sort()).toEqual([limitTest, titreTest].sort());
    expect(
      data<unknown[]>(
        await call(app, 'GET', `/vet/labs/catalog?category=${catCode}&q=aflatoxin&limit=20`, who.f),
      ),
    ).toHaveLength(1);
    expect(
      data<{ pickupInstructions: string }>(
        await call(app, 'GET', `/vet/labs/tests/${titreTest}`, who.f),
      ).pickupInstructions,
    ).toContain('4 °C');
    const slotId = await newSlot(2);
    const slots = data<{ slotId: string; available: number }[]>(
      await call(
        app,
        'GET',
        `/vet/labs/pickup-slots?farmId=${who.farmId}&testIds=${limitTest}`,
        who.f,
      ),
    );
    expect(slots.find((s) => s.slotId === slotId)?.available).toBe(2);
    expect((await book(who, slotId)).statusCode).toBe(201);
    const slot = await db.labPickupSlot.findUniqueOrThrow({ where: { id: slotId } });
    expect(
      errorOf(
        await call(
          app,
          'PATCH',
          `/admin/vet/pickup-slots/${slotId}`,
          maker,
          { capacity: 0 },
          { 'if-match': String(slot.version) },
        ),
      ).details?.reason,
    ).toBe('CAPACITY_BELOW_BOOKED');
    expect(
      (
        await call(
          app,
          'PATCH',
          `/admin/vet/pickup-slots/${slotId}`,
          maker,
          { capacity: 5 },
          { 'if-match': String(slot.version) },
        )
      ).statusCode,
    ).toBe(200);
  });

  it('book: ×5 parallel on a 3-place slot → 3 (SLOT_FULL for the rest); same key replays; mixed labs → 422', async () => {
    const slotId = await newSlot(3);
    const who = await kit.farmerWithFlock();
    const race = await Promise.all(Array.from({ length: 5 }, () => book(who, slotId)));
    expect(race.filter((r) => r.statusCode === 201)).toHaveLength(3);
    expect(
      race
        .filter((r) => r.statusCode === 409)
        .every((r) => errorOf(r).details?.reason === 'SLOT_FULL'),
    ).toBe(true);
    expect(await booked(slotId)).toBe(3);
    const key = randomUUID();
    const slot2 = await newSlot(5);
    const first = data<{
      booking: { bookingId: string; bookingNo: string };
      payment: { paymentId: string };
    }>(await book(who, slot2, [limitTest], key));
    expect(first.booking.bookingNo).toMatch(/^LT-\d{2}-\d{4,}$/);
    expect(first.payment.paymentId).toBeTruthy();
    const again = await book(who, slot2, [limitTest], key);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(await booked(slot2)).toBe(1);
    const otherLab = data<{ labId: string }>(
      await call(app, 'POST', '/admin/vet/labs', maker, {
        name: 'Other lab',
        address: 'Eluru, West Godavari',
      }),
    ).labId;
    const otherSlot = data<{ slotId: string }>(
      await call(app, 'POST', '/admin/vet/pickup-slots', maker, {
        labId: otherLab,
        startsAt: new Date(Date.now() + 40 * 3_600_000).toISOString(),
        endsAt: new Date(Date.now() + 42 * 3_600_000).toISOString(),
        capacity: 1,
      }),
    ).slotId;
    expect((await book(who, otherSlot)).statusCode).toBe(422);
  });

  it('payment: captured → PICKUP_SCHEDULED; timeout → PAYMENT_FAILED (place back once); late capture free → booked, full → refund', async () => {
    const who = await kit.farmerWithFlock();
    const slotId = await newSlot(1);
    const a = data<{ booking: { bookingId: string } }>(await book(who, slotId)).booking.bookingId;
    await db.labBooking.update({
      where: { id: a },
      data: { paymentExpiresAt: new Date(Date.now() - 1000) },
    });
    await labs().tick();
    await labs().tick();
    expect(await status(a)).toBe('PAYMENT_FAILED');
    expect(await booked(slotId)).toBe(0);
    await captured(a);
    expect(await status(a)).toBe('PICKUP_SCHEDULED');
    expect(await booked(slotId)).toBe(1);

    const slot2 = await newSlot(1);
    const b = data<{ booking: { bookingId: string } }>(await book(who, slot2)).booking.bookingId;
    await db.labBooking.update({
      where: { id: b },
      data: { paymentExpiresAt: new Date(Date.now() - 1000) },
    });
    await labs().tick();
    expect((await book(who, slot2)).statusCode).toBe(201);
    await captured(b);
    const row = await db.labBooking.findUniqueOrThrow({ where: { id: b } });
    expect(row).toMatchObject({ status: 'PAYMENT_FAILED', refundStatus: 'REQUESTED' });
    expect(await booked(slot2)).toBe(1);
  });

  it('tracking + results: accession required; maker ≠ checker; READY → COMPLETED on view; result line; PDF; cancel after collection → 409', async () => {
    const who = await kit.farmerWithFlock();
    const slotId = await newSlot(2);
    const id = data<{ booking: { bookingId: string } }>(await book(who, slotId)).booking.bookingId;
    await captured(id);
    const move = (to: string, extra: Record<string, unknown> = {}) =>
      call(app, 'POST', `/admin/vet/lab-bookings/${id}/status`, maker, { to, ...extra });
    expect(
      (await call(app, 'POST', `/admin/vet/lab-bookings/${id}/kit-dispatched`, maker)).statusCode,
    ).toBe(200);
    expect(
      (await call(app, 'POST', `/admin/vet/lab-bookings/${id}/kit-dispatched`, maker)).statusCode,
    ).toBe(409);
    expect((await move('SAMPLE_COLLECTED')).statusCode).toBe(200);
    expect((await call(app, 'POST', `/vet/labs/bookings/${id}/cancel`, who.f)).statusCode).toBe(
      409,
    );
    expect((await move('AT_LAB')).statusCode).toBe(422);
    expect((await move('AT_LAB', { accessionNo: 'GVL-26-1182' })).statusCode).toBe(200);
    expect((await move('TESTING')).statusCode).toBe(200);
    const itemId = (await db.labBookingItem.findFirstOrThrow({ where: { bookingId: id } })).id;
    expect(
      (await call(app, 'POST', `/admin/vet/lab-bookings/${id}/result/release`, checker)).statusCode,
    ).toBe(409);
    expect(
      (
        await call(app, 'PUT', `/admin/vet/lab-bookings/${id}/result`, maker, {
          itemId,
          data: { titres: [7] },
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await call(app, 'PUT', `/admin/vet/lab-bookings/${id}/result`, maker, {
          itemId,
          data: { value: 14 },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      errorOf(await call(app, 'POST', `/admin/vet/lab-bookings/${id}/result/release`, maker))
        .details?.reason,
    ).toBe('SAME_PERSON');
    expect(
      (await call(app, 'POST', `/admin/vet/lab-bookings/${id}/result/release`, checker)).statusCode,
    ).toBe(200);
    expect(
      (
        await call(app, 'PUT', `/admin/vet/lab-bookings/${id}/result`, maker, {
          itemId,
          data: { value: 1 },
        })
      ).statusCode,
    ).toBe(409);
    await expect(
      db.$executeRawUnsafe(
        `UPDATE "vet_lab_bookings" SET "status" = 'PICKUP_SCHEDULED' WHERE "id" = '${id}'::uuid`,
      ),
    ).rejects.toThrow();

    const mine = data<{
      items: { bookingId?: string; resultLine?: string | null; displayStatus: string }[];
      readyCount: number;
    }>(await call(app, 'GET', `/vet/labs/bookings?farmId=${who.farmId}&limit=20`, who.f));
    conforms(MyTestsSchema, mine);
    expect(mine.items.find((c) => c.bookingId === id)).toMatchObject({
      displayStatus: 'READY',
      resultLine: 'Result 14 ppb (limit 20) · Passed',
    });
    const detail = data<{ status: string; accessionNo: string; timeline: { done: boolean }[] }>(
      await call(app, 'GET', `/vet/labs/bookings/${id}`, who.f),
    );
    conforms(LabBookingSchema, detail);
    expect(detail).toMatchObject({ status: 'COMPLETED', accessionNo: 'GVL-26-1182' });
    expect(detail.timeline.every((s) => s.done)).toBe(true);
    // D-84: income and the lab's fee count from the day the report was ready.
    const row = await db.labBooking.findUniqueOrThrow({ where: { id } });
    expect(await booksOf(app, 'lab-bookings', [id])).toMatchObject([
      {
        no: row.bookingNo,
        done: true,
        closed: true,
        inHouse: false,
        providerId: row.labId,
        providerName: row.labName,
        paymentId: row.paymentId,
        feePaise: Number(row.amount) * 100,
        refundPaise: 0,
        doneAt: row.resultReadyAt?.toISOString(),
      },
    ]);
    const pdf = await call(app, 'GET', `/vet/labs/bookings/${id}/report.pdf`, who.f);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
    const foreign = await kit.farmerWithFlock();
    expect((await call(app, 'GET', `/vet/labs/bookings/${id}`, foreign.f)).statusCode).toBe(404);
  });

  it('vet request → consent nudge → approve → payment; decline / expiry give the place back; cancel paid → refund', async () => {
    const v = await kit.listedVet();
    const who = await kit.farmerWithFlock();
    const consultationId = await kit.booked(who, v.vetId, slotAt(4, '10:00'));
    await kit.reslot(db, consultationId, -5, 25);
    await call(app, 'POST', `/vet/doctor/consultations/${consultationId}/start`, v.doctor);
    await call(app, 'POST', `/vet/doctor/consultations/${consultationId}/complete`, v.doctor);
    const slotId = await newSlot(3);
    const doctorSlots = data<{ slotId: string }[]>(
      await call(app, 'GET', `/vet/doctor/labs/pickup-slots?farmId=${who.farmId}`, v.doctor),
    );
    expect(doctorSlots.map((s) => s.slotId)).toContain(slotId);
    const req = () =>
      call(app, 'POST', '/vet/doctor/labs/requests', v.doctor, {
        consultationId,
        flockId: who.flockId,
        testIds: [titreTest],
        pickupSlotId: slotId,
        note: 'Check ND protection',
      });
    const r1 = data<{ bookingId: string; status: string; orderedBy: { type: string } }>(
      await req(),
    );
    expect(r1).toMatchObject({ status: 'AWAITING_FARMER_CONSENT', orderedBy: { type: 'VET' } });
    const nudges = data<{ items: { id: string; type: string }[] }>(
      await call(app, 'GET', `/vet/me/nudges?farmId=${who.farmId}`, who.f),
    );
    expect(nudges.items.find((n) => n.type === 'LAB_CONSENT')?.id).toBe(`lab-${r1.bookingId}`);
    const ok1 = data<{ booking: { status: string }; payment: { paymentId: string } }>(
      await call(app, 'POST', `/vet/labs/bookings/${r1.bookingId}/consent`, who.f, {
        decision: 'APPROVE',
      }),
    );
    expect(ok1.booking.status).toBe('PENDING_PAYMENT');
    expect(ok1.payment.paymentId).toBeTruthy();

    const r2 = data<{ bookingId: string }>(await req());
    await call(app, 'POST', `/vet/labs/bookings/${r2.bookingId}/consent`, who.f, {
      decision: 'DECLINE',
    });
    expect(await status(r2.bookingId)).toBe('DECLINED');
    const r3 = data<{ bookingId: string }>(await req());
    await db.labBooking.update({
      where: { id: r3.bookingId },
      data: { consentExpiresAt: new Date(Date.now() - 1000) },
    });
    await labs().tick();
    expect(await db.labBooking.findUniqueOrThrow({ where: { id: r3.bookingId } })).toMatchObject({
      status: 'DECLINED',
      statusReason: 'EXPIRED',
    });
    expect(await booked(slotId)).toBe(1);

    await captured(r1.bookingId);
    expect(
      (await call(app, 'POST', `/vet/labs/bookings/${r1.bookingId}/cancel`, who.f)).statusCode,
    ).toBe(200);
    expect(await db.labBooking.findUniqueOrThrow({ where: { id: r1.bookingId } })).toMatchObject({
      status: 'CANCELLED',
      refundStatus: 'REQUESTED',
    });
    const [cancelled, declined] = await booksOf(app, 'lab-bookings', [r1.bookingId, r2.bookingId]);
    expect(cancelled).toMatchObject({ done: false, closed: true });
    expect(cancelled?.refundPaise).toBe(cancelled?.feePaise);
    expect(declined).toBeUndefined(); // never paid
    expect(await booked(slotId)).toBe(0);
    const stranger = await kit.listedVet();
    expect(
      (
        await call(app, 'POST', '/vet/doctor/labs/requests', stranger.doctor, {
          consultationId,
          flockId: who.flockId,
          testIds: [titreTest],
          pickupSlotId: slotId,
        })
      ).statusCode,
    ).toBe(404);
  });

  it('rejected sample → re-pickup on a new slot (free) or admin cancel with refund', async () => {
    const who = await kit.farmerWithFlock();
    const slotId = await newSlot(2);
    const id = data<{ booking: { bookingId: string } }>(await book(who, slotId)).booking.bookingId;
    await captured(id);
    expect(
      (
        await call(app, 'POST', `/admin/vet/lab-bookings/${id}/status`, maker, {
          to: 'SAMPLE_REJECTED',
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await call(app, 'POST', `/admin/vet/lab-bookings/${id}/status`, maker, {
          to: 'SAMPLE_REJECTED',
          reason: 'Birds were frozen, not chilled',
        })
      ).statusCode,
    ).toBe(200);
    expect(await booked(slotId)).toBe(0);
    const slot2 = await newSlot(1);
    expect(
      (
        await call(app, 'POST', `/admin/vet/lab-bookings/${id}/repickup`, maker, {
          pickupSlotId: slot2,
        })
      ).statusCode,
    ).toBe(200);
    expect(await booked(slot2)).toBe(1);
    expect(await status(id)).toBe('PICKUP_SCHEDULED');
    expect(
      (
        await call(app, 'POST', `/admin/vet/lab-bookings/${id}/cancel`, maker, {
          reason: 'Farmer asked to stop',
        })
      ).statusCode,
    ).toBe(200);
    expect(await db.labBooking.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'CANCELLED',
      refundStatus: 'REQUESTED',
    });
    expect(
      (await call(app, 'GET', '/admin/vet/lab-bookings?limit=5', staff(['vets.view']))).statusCode,
    ).toBe(403);
  });
});
