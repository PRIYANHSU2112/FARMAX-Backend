import { createHmac, randomUUID } from 'node:crypto';

import type { Database } from '@farmx/database/client';
import type { FastifyInstance } from 'fastify';
import type Joi from 'joi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { asValue } from 'awilix';

import { hmacJson } from '../../src/adapters/jcs.js';
import { createRtc } from '../../src/adapters/rtc.js';
import { istToUtc } from '../../src/features/availability/availability.rules.js';
import {
  ConfirmSchema,
  ConsultationSchema,
  HoldSchema,
  VetContextSchema,
} from '../../src/features/consultations/index.js';
import { addDays, todayIst } from '../../src/middleware/http.js';
import {
  DB_URL,
  TELEPHONY_SECRET,
  booksOf,
  buildTestApp,
  call,
  data,
  errorOf,
  farmer,
  newFarm,
  newOrder,
  payments,
  staff,
} from './harness.js';

/**
 * D-63 phase 3 against Postgres: holds (EXCLUDE + savepoints, ×10 races, "Any vet", idempotent
 * replay, hold replaces hold), prepare / confirm / capture, payment timeout + late capture,
 * instant queue (one open per farmer, one winner per accept, re-queue keeps firstQueuedAt),
 * one live consult per vet, cancel refunds, BOOKINGS_AFFECTED, busy slots, IDOR, masked calls
 * + signed webhook, auto-end, the transition trigger, gap-free numbers; D-81 P4 in-app calls
 * (busy across vets, answer, signed Agora webhook, attempts per mode, ring timeout, auto-end).
 */
const RTC_SECRET = 'it-agora-ncs-secret-0123456789abcdef';
const suite = DB_URL === undefined ? describe.skip : describe;

let app: FastifyInstance;
let db: Database;
const TAG = randomUUID().slice(0, 6).toUpperCase();
let regNo = 0;
/** Farms this suite created (their flocks are closed afterwards: the nightly reconcile walks them). */
const FARMS: string[] = [];
const W1 = randomUUID();
const ADMIN = staff(['vets.view', 'vets.manage', 'vets.configure']);
const CHECKER = staff(['vets.view', 'vets.manage']);

interface Hold {
  consultationId: string;
  consultNo: string;
  status: string;
  vet: { vetId: string };
  feeQuoteVersion: number;
  fee: string;
}
interface Consult {
  consultationId: string;
  status: string;
  vet: { vetId: string } | null;
  slot: { start: string } | null;
  queue: { position: number } | null;
  refund: { status: string; amount: string | null } | null;
  call: { status: string; connectedSec: number } | null;
  canCall: boolean;
}

const conforms = (schema: Joi.Schema, value: unknown) => {
  const { error } = schema.validate(value, { allowUnknown: false });
  expect(error?.message).toBeUndefined();
};

/** IST wall clock `hh:mm` on today + `days` → the UTC ISO slot start. */
const slotAt = (days: number, hhmm: string) =>
  istToUtc(
    addDays(todayIst(), days),
    Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5)),
  ).toISOString();

suite('vet-service phase 3: booking, instant queue, calls (Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp({ AGORA_NCS_SECRET: RTC_SECRET });
    // In-app calls on fake tokens; config stays RTC none, so VIDEO is still unbookable.
    app.diContainer.register({ rtc: asValue(createRtc({ RTC_PROVIDER: 'mock' } as never)) });
    db = app.diContainer.resolve('db');
  });
  afterAll(async () => {
    // Leave no listed vets or open flocks behind (other suites page through the shared farmer
    // directory; the flock reconcile test walks every ACTIVE flock).
    await db.flock.updateMany({
      where: { farmId: { in: FARMS }, status: 'ACTIVE' },
      data: { status: 'CLOSED', closedAt: new Date() },
    });
    await db.vet.updateMany({
      where: { name: { startsWith: `Dr. Booking ${TAG}` }, status: { in: ['ACTIVE', 'ON_LEAVE'] } },
      data: { status: 'INACTIVE' },
    });
    await app.close();
  });

  const ALL_WEEK = Array.from({ length: 7 }, (_, i) => ({
    weekday: i + 1,
    start: '00:00',
    end: '24:00',
    slotMinutes: 30,
    modes: ['VOICE', 'CHAT'],
  }));

  /** A listed vet with a linked doctor account; returns its id and the doctor token. */
  const listedVet = async (over: Record<string, unknown> = {}) => {
    regNo += 1;
    const doctor = staff(['vets.consult']);
    const created = await call(app, 'POST', '/admin/vet/vets', ADMIN, {
      kind: 'FARMX',
      nodeId: W1,
      name: `Dr. Booking ${TAG}-${String(regNo)}`,
      degrees: ['BVSc'],
      specialities: ['LAYERS'],
      languages: ['EN'],
      territoryCodes: ['WG'],
      serviceTypes: ['PANEL'],
      modes: ['VOICE', 'CHAT'],
      registrationNo: `BK-${TAG}-${String(regNo)}`,
      council: 'APSVC',
      registrationValidTill: '2030-12-31',
      userId: doctor,
      ...over,
    });
    expect(created.statusCode).toBe(201);
    const vetId = data<{ id: string }>(created).id;
    expect(
      (await call(app, 'POST', `/admin/vet/vets/${vetId}/verify-registration`, CHECKER)).statusCode,
    ).toBe(200);
    const put = await call(
      app,
      'PUT',
      `/admin/vet/vets/${vetId}/availability`,
      ADMIN,
      { rules: ALL_WEEK },
      { 'if-match': '0' },
    );
    expect(put.statusCode).toBe(200);
    return { vetId, doctor };
  };

  /** A farmer with an ACTIVE farm and one placed flock. */
  const farmerWithFlock = async () => {
    const f = farmer();
    const farmId = newFarm(f, 'ACTIVE', { territoryCode: 'WG', productionTypes: ['LAYER'] });
    FARMS.push(farmId);
    const shed = data<{ id: string }>(
      await call(app, 'POST', `/vet/farms/${farmId}/sheds`, f, { name: 'Shed 3', housing: 'CAGE' }),
    );
    const flock = data<{ id: string }>(
      await call(app, 'POST', `/vet/sheds/${shed.id}/flocks`, f, {
        birdType: 'LAYER',
        placedOn: addDays(todayIst(), -60),
        ageAtPlacementDays: 126,
        initialStrength: 15200,
      }),
    );
    return { f, farmId, flockId: flock.id };
  };

  const hold = (token: string, body: Record<string, unknown>, key = `hold-${randomUUID()}`) =>
    call(
      app,
      'POST',
      '/vet/consultations/holds',
      token,
      { mode: 'VOICE', ...body },
      {
        'idempotency-key': key,
      },
    );

  const capture = async (consultationId: string, amountPaise = 29900) => {
    const p = payments.created.get(consultationId);
    const life = app.diContainer.resolve('consultationsLifecycle');
    await app.diContainer.resolve('runInTransaction')((tx) =>
      life.onCaptured(
        tx,
        {
          paymentId: p?.paymentId ?? randomUUID(),
          paymentNo: 'TXN-1',
          referenceType: 'CONSULTATION',
          referenceId: consultationId,
          userId: p?.userId ?? randomUUID(),
          amountPaise,
          expectedPaise: amountPaise,
          currency: 'INR',
          method: 'upi',
          providerPaymentId: 'pay_1',
        },
        randomUUID(),
      ),
    );
  };

  const get = async (token: string, id: string) =>
    data<Consult>(await call(app, 'GET', `/vet/consultations/${id}`, token));

  const refundEvents = (consultationId: string) =>
    db.outboxEvent.count({
      where: {
        type: 'vet.refund_requested.v1',
        payload: { path: ['data', 'referenceId'], equals: consultationId },
      },
    });

  /** Hold → confirm → capture: a BOOKED consult. */
  const booked = async (
    who: { f: string; farmId: string; flockId: string },
    vetId: string,
    slotStart: string,
  ) => {
    const h = data<Hold>(
      await hold(who.f, { farmId: who.farmId, vetId, slotStart, flockId: who.flockId }),
    );
    const c = await call(app, 'POST', `/vet/consultations/${h.consultationId}/confirm`, who.f, {
      feeQuoteVersion: h.feeQuoteVersion,
    });
    expect(c.statusCode).toBe(200);
    await capture(h.consultationId);
    return h.consultationId;
  };

  it('book: hold → prepare → confirm → capture = BOOKED; Figma shapes; slot shown taken', async () => {
    const { vetId } = await listedVet();
    const who = await farmerWithFlock();
    const slotStart = slotAt(2, '11:30');
    const res = await hold(who.f, {
      farmId: who.farmId,
      vetId,
      slotStart,
      flockId: who.flockId,
      whatsappReminder: true,
    });
    expect(res.statusCode).toBe(201);
    const h = data<Hold>(res);
    conforms(HoldSchema, h);
    expect(h).toMatchObject({ status: 'HOLD', fee: '299.00' });
    expect(h.consultNo).toMatch(/^VC-\d{2}-\d{4,}$/);

    const prep = await call(app, 'PUT', `/vet/consultations/${h.consultationId}/prepare`, who.f, {
      observation: 'Egg drop 6% since Monday',
      attachments: ['video.clip', 'photo1.sig'],
      sharePurchasesAndRx: true,
    });
    expect(prep.statusCode).toBe(200);
    const prepared = data<
      Consult & { attachments: { kind: string }[]; share: { purchasesAndRx: boolean } }
    >(prep);
    expect(prepared.attachments.map((a) => a.kind).sort()).toEqual(['PDF', 'VIDEO']);
    expect(prepared.share.purchasesAndRx).toBe(true);

    const stale = await call(app, 'POST', `/vet/consultations/${h.consultationId}/confirm`, who.f, {
      feeQuoteVersion: h.feeQuoteVersion + 1,
    });
    expect(errorOf(stale).details?.reason).toBe('FEE_QUOTE_CHANGED');
    const conf = await call(app, 'POST', `/vet/consultations/${h.consultationId}/confirm`, who.f, {
      feeQuoteVersion: h.feeQuoteVersion,
    });
    expect(conf.statusCode).toBe(200);
    conforms(ConfirmSchema, data(conf));
    const again = await call(app, 'POST', `/vet/consultations/${h.consultationId}/confirm`, who.f, {
      feeQuoteVersion: h.feeQuoteVersion,
    });
    expect(data<{ payment: { paymentId: string } }>(again).payment.paymentId).toBe(
      payments.created.get(h.consultationId)?.paymentId,
    );
    await capture(h.consultationId);
    const c = await get(who.f, h.consultationId);
    conforms(ConsultationSchema, c);
    expect(c.status).toBe('BOOKED');

    const slots = data<{ days: { slots: { start: string; available: boolean }[] }[] }>(
      await call(
        app,
        'GET',
        `/vet/vets/${vetId}/slots?from=${addDays(todayIst(), 2)}&days=1`,
        who.f,
      ),
    );
    expect(slots.days[0]?.slots.find((s) => s.start === slotStart)?.available).toBe(false);
  });

  it('race: 10 farmers, one slot → exactly one hold, the rest 409 SLOT_TAKEN with alternatives', async () => {
    const { vetId } = await listedVet();
    const slotStart = slotAt(3, '10:00');
    const people = await Promise.all(Array.from({ length: 10 }, () => farmerWithFlock()));
    const res = await Promise.all(
      people.map((p) => hold(p.f, { farmId: p.farmId, vetId, slotStart })),
    );
    expect(res.filter((r) => r.statusCode === 201)).toHaveLength(1);
    const lost = res.filter((r) => r.statusCode === 409);
    expect(lost).toHaveLength(9);
    for (const r of lost) {
      expect(errorOf(r).details?.reason).toBe('SLOT_TAKEN');
      expect(Array.isArray(errorOf(r).details?.alternatives)).toBe(true);
    }
  });

  it('hold: Idempotency-Key ×5 replays one hold; a new hold expires the previous one', async () => {
    const { vetId } = await listedVet();
    const who = await farmerWithFlock();
    const key = `same-${randomUUID()}`;
    const body = { farmId: who.farmId, vetId, slotStart: slotAt(3, '12:00') };
    const res = await Promise.all(Array.from({ length: 5 }, () => hold(who.f, body, key)));
    const ids = new Set(
      res.filter((r) => r.statusCode === 201).map((r) => data<Hold>(r).consultationId),
    );
    expect(ids.size).toBe(1);
    const first = [...ids][0] ?? '';
    const second = data<Hold>(await hold(who.f, { ...body, slotStart: slotAt(3, '12:30') }));
    expect((await get(who.f, first)).status).toBe('EXPIRED');
    expect((await get(who.f, second.consultationId)).status).toBe('HOLD');
  });

  it('"Any vet": a busy best match → the next vet; all busy → SLOT_TAKEN', async () => {
    // A language chip only these two vets speak keeps the candidate set fixed.
    const lang = `L${TAG}`.replace(/[^A-Z0-9]/g, 'X');
    expect(
      (
        await call(app, 'POST', '/admin/vet/options', ADMIN, {
          kind: 'LANGUAGE',
          code: lang,
          label: `Test ${TAG}`,
        })
      ).statusCode,
    ).toBe(201);
    const a = await listedVet({ languages: [lang] });
    const b = await listedVet({ languages: [lang] });
    const slotStart = slotAt(4, '09:00');
    const [p1, p2, p3] = await Promise.all([
      farmerWithFlock(),
      farmerWithFlock(),
      farmerWithFlock(),
    ]);
    await booked(p1, a.vetId, slotStart);
    const any = await hold(p2.f, { farmId: p2.farmId, vetId: null, slotStart, language: lang });
    expect(any.statusCode).toBe(201);
    expect(data<Hold>(any).vet.vetId).toBe(b.vetId);
    const last = await hold(p3.f, { farmId: p3.farmId, vetId: null, slotStart, language: lang });
    expect(errorOf(last).details?.reason).toBe('SLOT_TAKEN');
  });

  it('modes: VIDEO → 422 MODE_UNAVAILABLE before any payment', async () => {
    const { vetId } = await listedVet();
    const who = await farmerWithFlock();
    const before = payments.created.size;
    const res = await hold(who.f, {
      farmId: who.farmId,
      vetId,
      slotStart: slotAt(2, '15:00'),
      mode: 'VIDEO',
    });
    expect(res.statusCode).toBe(422);
    expect(errorOf(res).details?.reason).toBe('MODE_UNAVAILABLE');
    const inst = await call(
      app,
      'POST',
      '/vet/consultations/instant',
      who.f,
      { farmId: who.farmId, mode: 'VIDEO' },
      { 'idempotency-key': `i-${randomUUID()}` },
    );
    expect(inst.statusCode).toBe(422);
    expect(payments.created.size).toBe(before);
  });

  it('payment timeout → PAYMENT_FAILED (+failedAt); late capture: free → BOOKED, rebooked → refund', async () => {
    const { vetId } = await listedVet();
    const who = await farmerWithFlock();
    const h = data<Hold>(
      await hold(who.f, { farmId: who.farmId, vetId, slotStart: slotAt(5, '10:00') }),
    );
    await call(app, 'POST', `/vet/consultations/${h.consultationId}/confirm`, who.f, {
      feeQuoteVersion: h.feeQuoteVersion,
    });
    await db.consultation.update({
      where: { id: h.consultationId },
      data: { paymentExpiresAt: new Date(Date.now() - 1000) },
    });
    const life = app.diContainer.resolve('consultationsLifecycle');
    expect(await life.paymentTimeouts()).toBeGreaterThanOrEqual(1);
    const failed = await db.consultation.findUniqueOrThrow({ where: { id: h.consultationId } });
    expect(failed.status).toBe('PAYMENT_FAILED');
    expect(failed.failedAt).not.toBeNull();
    expect(payments.cancelled).toContain(payments.created.get(h.consultationId)?.paymentId);
    await capture(h.consultationId);
    expect((await get(who.f, h.consultationId)).status).toBe('BOOKED');

    // Rebooked after the failure → the late payment is refunded instead.
    const w2 = await farmerWithFlock();
    const h2 = data<Hold>(
      await hold(w2.f, { farmId: w2.farmId, vetId, slotStart: slotAt(5, '11:00') }),
    );
    await call(app, 'POST', `/vet/consultations/${h2.consultationId}/confirm`, w2.f, {
      feeQuoteVersion: h2.feeQuoteVersion,
    });
    await db.consultation.update({
      where: { id: h2.consultationId },
      data: { paymentExpiresAt: new Date(Date.now() - 1000) },
    });
    await life.paymentTimeouts();
    await hold(w2.f, { farmId: w2.farmId, vetId, slotStart: slotAt(5, '12:00') });
    await capture(h2.consultationId);
    const c2 = await get(w2.f, h2.consultationId);
    expect(c2.status).toBe('PAYMENT_FAILED');
    expect(c2.refund?.status).toBe('REQUESTED');
    expect(await refundEvents(h2.consultationId)).toBe(1);
  });

  it('instant: one open per farmer; one winner of 5 accepts; re-queue keeps firstQueuedAt; max → NO_SHOW_VET + refund', async () => {
    const vets = await Promise.all(Array.from({ length: 5 }, () => listedVet()));
    const who = await farmerWithFlock();
    const ask = () =>
      call(
        app,
        'POST',
        '/vet/consultations/instant',
        who.f,
        { farmId: who.farmId, mode: 'CHAT', question: 'Birds gasping' },
        { 'idempotency-key': `i-${randomUUID()}` },
      );
    const first = await ask();
    expect(first.statusCode).toBe(201);
    expect(errorOf(await ask()).details?.reason).toBe('INSTANT_ALREADY_OPEN');
    const id = data<{ consultation: Consult }>(first).consultation.consultationId;
    await capture(id);
    const waiting = await get(who.f, id);
    expect(waiting.status).toBe('WAITING');
    expect(waiting.queue?.position).toBeGreaterThanOrEqual(1);
    const queuedAt = (await db.consultation.findUniqueOrThrow({ where: { id } })).firstQueuedAt;

    const accepts = await Promise.all(
      vets.map((v) => call(app, 'POST', `/vet/doctor/queue/${id}/accept`, v.doctor)),
    );
    expect(accepts.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(accepts.filter((r) => r.statusCode === 409)).toHaveLength(4);

    const life = app.diContainer.resolve('consultationsLifecycle');
    const s = await app.diContainer.resolve('settingsService').snapshot();
    for (let i = 1; i <= s.maxAssignAttempts; i += 1) {
      const row = await db.consultation.findUniqueOrThrow({ where: { id } });
      if (row.status === 'WAITING') {
        const v = vets[i % vets.length];
        expect(
          (await call(app, 'POST', `/vet/doctor/queue/${id}/accept`, v?.doctor ?? '')).statusCode,
        ).toBe(200);
      }
      await db.consultation.update({
        where: { id },
        data: { assignedAt: new Date(Date.now() - 3_600_000) },
      });
      await life.assignTimeouts();
      const after = await db.consultation.findUniqueOrThrow({ where: { id } });
      expect(after.firstQueuedAt?.getTime()).toBe(queuedAt?.getTime());
      if (i < s.maxAssignAttempts) {
        expect(after.status).toBe('WAITING');
        expect(after.vetId).toBeNull();
        expect(after.slotStart).toBeNull();
      } else {
        expect(after.status).toBe('NO_SHOW_VET');
        expect(after.refundStatus).toBe('REQUESTED');
      }
    }
  });

  it('accept: a booking inside the session window → VET_SLOT_CONFLICT; one live consult per vet → VET_BUSY', async () => {
    const v = await listedVet();
    const at = (fromMin: number, toMin: number) => ({
      slotStart: new Date(Date.now() + fromMin * 60_000),
      slotEnd: new Date(Date.now() + toMin * 60_000),
      blockedUntil: new Date(Date.now() + toMin * 60_000),
    });
    // A booked consult starting inside this vet's next instant session window.
    const p1 = await farmerWithFlock();
    const near = await booked(p1, v.vetId, slotAt(6, '09:00'));
    await db.consultation.update({ where: { id: near }, data: at(5, 35) });
    const p2 = await farmerWithFlock();
    const inst = await call(
      app,
      'POST',
      '/vet/consultations/instant',
      p2.f,
      { farmId: p2.farmId, mode: 'VOICE' },
      { 'idempotency-key': `i-${randomUUID()}` },
    );
    const instId = data<{ consultation: Consult }>(inst).consultation.consultationId;
    await capture(instId);
    const conflict = await call(app, 'POST', `/vet/doctor/queue/${instId}/accept`, v.doctor);
    expect(errorOf(conflict).details?.reason).toBe('VET_SLOT_CONFLICT');
    expect((await get(p2.f, instId)).status).toBe('WAITING');

    // A session running over time: while it is live, starting the next one is refused.
    const p3 = await farmerWithFlock();
    const running = await booked(p3, v.vetId, slotAt(6, '10:00'));
    await db.consultation.update({ where: { id: running }, data: at(-40, -10) });
    const doc = (id: string, action: string) =>
      call(app, 'POST', `/vet/doctor/consultations/${id}/${action}`, v.doctor);
    expect((await doc(running, 'start')).statusCode).toBe(200);
    expect(errorOf(await doc(near, 'start')).details?.reason).toBe('VET_BUSY');
    const done = await doc(running, 'complete');
    expect(done.statusCode).toBe(200);
    expect((await doc(near, 'start')).statusCode).toBe(200);
  });

  it('cancel: BOOKED far ahead → full refund once; inside the window → none', async () => {
    const { vetId } = await listedVet();
    const who = await farmerWithFlock();
    const id = await booked(who, vetId, slotAt(6, '16:00'));
    const res = await call(app, 'POST', `/vet/consultations/${id}/cancel`, who.f, {
      reason: 'Birds recovered',
    });
    expect(res.statusCode).toBe(200);
    expect(data<Consult>(res).refund).toEqual({ status: 'REQUESTED', amount: '299.00' });
    expect(await refundEvents(id)).toBe(1);
    expect(
      errorOf(await call(app, 'POST', `/vet/consultations/${id}/cancel`, who.f, {})).details
        ?.reason,
    ).toBe('NOT_CANCELLABLE');

    const w2 = await farmerWithFlock();
    const late = await booked(w2, vetId, slotAt(6, '17:00'));
    await db.consultation.update({
      where: { id: late },
      data: {
        slotStart: new Date(Date.now() + 30 * 60_000),
        slotEnd: new Date(Date.now() + 60 * 60_000),
        blockedUntil: new Date(Date.now() + 60 * 60_000),
      },
    });
    const r2 = await call(app, 'POST', `/vet/consultations/${late}/cancel`, w2.f, {});
    expect(data<Consult>(r2).refund).toBeNull();
  });

  it('BOOKINGS_AFFECTED: time off over a booked consult → 409 with the list; holds just expire', async () => {
    const { vetId } = await listedVet();
    const who = await farmerWithFlock();
    const slotStart = slotAt(7, '10:00');
    const id = await booked(who, vetId, slotStart);
    const off = (startsAt: string, endsAt: string) =>
      call(app, 'POST', `/admin/vet/vets/${vetId}/time-off`, ADMIN, {
        startsAt,
        endsAt,
        reason: 'Conference',
      });
    const r = await off(slotAt(7, '09:00'), slotAt(7, '12:00'));
    expect(r.statusCode).toBe(409);
    expect(errorOf(r).details?.reason).toBe('BOOKINGS_AFFECTED');
    expect(
      (errorOf(r).details?.consultations as { consultationId: string }[])[0]?.consultationId,
    ).toBe(id);

    const w2 = await farmerWithFlock();
    const h = data<Hold>(
      await hold(w2.f, { farmId: w2.farmId, vetId, slotStart: slotAt(8, '10:00') }),
    );
    expect((await off(slotAt(8, '09:00'), slotAt(8, '12:00'))).statusCode).toBe(201);
    expect((await get(w2.f, h.consultationId)).status).toBe('EXPIRED');

    const leave = await call(app, 'POST', `/admin/vet/vets/${vetId}/status`, ADMIN, {
      to: 'ON_LEAVE',
      reason: 'Family emergency',
    });
    expect(errorOf(leave).details?.reason).toBe('BOOKINGS_AFFECTED');
    // Reassign clears it.
    const other = await listedVet();
    expect(
      (
        await call(app, 'POST', `/admin/vet/consultations/${id}/reassign`, ADMIN, {
          vetId: other.vetId,
          reason: 'Vet on leave',
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await call(app, 'POST', `/admin/vet/vets/${vetId}/status`, ADMIN, {
          to: 'ON_LEAVE',
          reason: 'Family emergency',
        })
      ).statusCode,
    ).toBe(200);
  });

  it('race #38 / #50: time off vs 10 parallel holds → no hold survives inside it; vet updates never wait', async () => {
    const { vetId } = await listedVet();
    const people = await Promise.all(Array.from({ length: 10 }, () => farmerWithFlock()));
    const slots = Array.from({ length: 10 }, (_, i) =>
      slotAt(13, `${String(9 + Math.floor(i / 2)).padStart(2, '0')}:${i % 2 === 0 ? '00' : '30'}`),
    );
    const [off, ...holds] = await Promise.all([
      call(app, 'POST', `/admin/vet/vets/${vetId}/time-off`, ADMIN, {
        startsAt: slotAt(13, '08:00'),
        endsAt: slotAt(13, '15:00'),
        reason: 'Field visit day',
      }),
      ...people.map((p, i) => hold(p.f, { farmId: p.farmId, vetId, slotStart: slots[i] })),
    ]);
    expect(off.statusCode).toBe(201);
    for (const h of holds) expect([201, 409]).toContain(h.statusCode);
    const live = await db.consultation.count({
      where: {
        vetId,
        status: 'HOLD',
        slotStart: { gte: new Date(slotAt(13, '08:00')), lt: new Date(slotAt(13, '15:00')) },
      },
    });
    expect(live).toBe(0);

    // FOR KEY SHARE (bookings) never blocks a plain vet row update (rating totals, presence).
    const p = await Promise.all(Array.from({ length: 10 }, () => farmerWithFlock()));
    const started = Date.now();
    await Promise.all([
      ...p.map((x, i) =>
        hold(x.f, { farmId: x.farmId, vetId, slotStart: slotAt(14, `1${String(i % 10)}:00`) }),
      ),
      ...Array.from({ length: 5 }, () =>
        db.vet.update({
          where: { id: vetId },
          data: { ratingSum: { increment: 5 }, ratingCount: { increment: 1 } },
        }),
      ),
    ]);
    expect(Date.now() - started).toBeLessThan(15_000);
    const v = await db.vet.findUniqueOrThrow({ where: { id: vetId } });
    expect(v.ratingCount).toBe(5);
  });

  it("IDOR: another farm's consult / order / context → 404; order context shape", async () => {
    const { vetId } = await listedVet();
    const a = await farmerWithFlock();
    const b = await farmerWithFlock();
    const id = await booked(a, vetId, slotAt(9, '10:00'));
    expect((await call(app, 'GET', `/vet/consultations/${id}`, b.f)).statusCode).toBe(404);
    expect((await call(app, 'POST', `/vet/consultations/${id}/cancel`, b.f, {})).statusCode).toBe(
      404,
    );
    expect((await call(app, 'POST', `/vet/consultations/${id}/call-me`, b.f)).statusCode).toBe(404);
    const orderA = newOrder(a.farmId, a.f);
    const ctx = await call(
      app,
      'GET',
      `/vet/orders/${orderA.id}/vet-context?farmId=${a.farmId}`,
      a.f,
    );
    expect(ctx.statusCode).toBe(200);
    conforms(VetContextSchema, data(ctx));
    expect(
      (await call(app, 'GET', `/vet/orders/${orderA.id}/vet-context?farmId=${b.farmId}`, b.f))
        .statusCode,
    ).toBe(404);
    const foreign = await hold(b.f, {
      farmId: b.farmId,
      vetId,
      slotStart: slotAt(9, '11:00'),
      context: { orderId: orderA.id },
    });
    expect(foreign.statusCode).toBe(404);
    const flockOfA = await hold(b.f, {
      farmId: b.farmId,
      vetId,
      slotStart: slotAt(9, '11:30'),
      flockId: a.flockId,
    });
    expect(flockOfA.statusCode).toBe(422);
    expect(
      (
        await hold(b.f, {
          farmId: b.farmId,
          vetId,
          slotStart: slotAt(9, '12:00'),
          context: { rxId: randomUUID() },
        })
      ).statusCode,
    ).toBe(404);
  });

  it('masked call: call-me → bridge; signed webhook moves forward only, dedups, counts as vet activity', async () => {
    const v = await listedVet();
    const who = await farmerWithFlock();
    const id = await booked(who, v.vetId, slotAt(10, '10:00'));
    await db.consultation.update({
      where: { id },
      data: {
        slotStart: new Date(Date.now() + 5 * 60_000),
        slotEnd: new Date(Date.now() + 35 * 60_000),
        blockedUntil: new Date(Date.now() + 35 * 60_000),
      },
    });
    expect(
      errorOf(await call(app, 'POST', `/vet/consultations/${id}/call-me`, who.f)).details?.reason,
    ).toBe('CONSULT_NOT_LIVE');
    expect(
      (await call(app, 'POST', `/vet/doctor/consultations/${id}/start`, v.doctor)).statusCode,
    ).toBe(200);
    const taps = await Promise.all(
      [1, 2, 3].map(() => call(app, 'POST', `/vet/consultations/${id}/call-me`, who.f)),
    );
    expect(taps.filter((r) => r.statusCode === 201)).toHaveLength(1);
    const session = await db.callSession.findFirstOrThrow({ where: { consultationId: id } });
    const callId = session.providerCallId ?? '';
    const hook = (event: Record<string, unknown>, sig?: string) =>
      call(app, 'POST', '/vet/webhooks/telephony', null, event, {
        'x-telephony-signature': sig ?? hmacJson(TELEPHONY_SECRET, event),
      });
    const answered = { callId, event: 'ANSWERED', occurredAt: new Date().toISOString() };
    expect((await hook(answered, 'ab'.repeat(32))).statusCode).toBe(401);
    expect(data<{ outcome: string }>(await hook(answered)).outcome).toBe('applied');
    expect(data<{ outcome: string }>(await hook(answered)).outcome).toBe('duplicate');
    const done = {
      callId,
      event: 'COMPLETED',
      occurredAt: new Date().toISOString(),
      durationSec: 522,
    };
    expect(data<{ outcome: string }>(await hook(done)).outcome).toBe('applied');
    const ringing = { callId, event: 'RINGING', occurredAt: new Date().toISOString() };
    expect(data<{ outcome: string }>(await hook(ringing)).outcome).toBe('ignored');
    const c = await get(who.f, id);
    expect(c.call).toMatchObject({ status: 'COMPLETED', connectedSec: 522 });
    const row = await db.consultation.findUniqueOrThrow({ where: { id } });
    expect(row.lastVetActivityAt).not.toBeNull();
    // Chat: "Call ended · 08:42" card (→ Rate Consult / Get Summary).
    const card = await db.chatMessage.findFirst({
      where: { consultationId: id, cardType: 'CALL_ENDED' },
    });
    expect(card?.card).toMatchObject({ connectedSec: 522 });
  });

  it('auto-end: idle with no vet activity → NO_SHOW_VET + refund; with activity → COMPLETED', async () => {
    const v1 = await listedVet();
    const v2 = await listedVet();
    const a = await farmerWithFlock();
    const b = await farmerWithFlock();
    const idle = await booked(a, v1.vetId, slotAt(11, '10:00'));
    const active = await booked(b, v2.vetId, slotAt(11, '10:00'));
    const past = {
      slotStart: new Date(Date.now() - 3 * 3_600_000),
      slotEnd: new Date(Date.now() - 2.5 * 3_600_000),
      blockedUntil: new Date(Date.now() - 2.5 * 3_600_000),
    };
    for (const id of [idle, active])
      await db.consultation.update({
        where: { id },
        data: { ...past, status: 'IN_PROGRESS', prevStatus: 'BOOKED', startedAt: past.slotStart },
      });
    await db.consultation.update({
      where: { id: active },
      data: { lastVetActivityAt: new Date(Date.now() - 2 * 3_600_000) },
    });
    await app.diContainer.resolve('consultationsLifecycle').autoEnd();
    const i = await db.consultation.findUniqueOrThrow({ where: { id: idle } });
    const k = await db.consultation.findUniqueOrThrow({ where: { id: active } });
    expect(i.status).toBe('NO_SHOW_VET');
    expect(i.refundStatus).toBe('REQUESTED');
    expect(k.status).toBe('COMPLETED');
    expect(k.autoEnded).toBe(true);
    // D-84: money of the first goes back in full, the second is income and a fee for its vet.
    expect(await booksOf(app, 'consultations', [idle, active])).toMatchObject([
      { done: false, closed: true, paymentId: i.paymentId, feePaise: 29_900, refundPaise: 29_900 },
      {
        no: k.consultNo,
        done: true,
        closed: true,
        doneAt: k.endedAt?.toISOString(),
        farmerUserId: b.f,
        providerId: v2.vetId,
        paymentId: k.paymentId,
        feePaise: 29_900,
        refundPaise: 0,
      },
    ]);
  });

  it('DB guards: an illegal raw status change is refused; numbers stay gap-free under ×10', async () => {
    const { vetId } = await listedVet();
    const who = await farmerWithFlock();
    const h = data<Hold>(
      await hold(who.f, { farmId: who.farmId, vetId, slotStart: slotAt(12, '10:00') }),
    );
    await expect(
      db.$executeRawUnsafe(
        `UPDATE "consultations" SET "status" = 'COMPLETED' WHERE "id" = '${h.consultationId}'::uuid`,
      ),
    ).rejects.toThrow();
    const many = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const p = await farmerWithFlock();
        return hold(p.f, {
          farmId: p.farmId,
          vetId,
          slotStart: slotAt(12, `1${String(i % 10)}:30`),
        });
      }),
    );
    const nos = many
      .filter((r) => r.statusCode === 201)
      .map((r) => Number(data<Hold>(r).consultNo.split('-')[2]))
      .sort((x, y) => x - y);
    expect(nos).toHaveLength(10);
    expect(new Set(nos).size).toBe(10);
    expect((nos.at(-1) ?? 0) - (nos[0] ?? 0)).toBeLessThan(10 + 50);
  });

  it('in-app calls: busy across vets, answer, signed webhook, attempts per mode, timeout, auto-end', async () => {
    const v = await listedVet();
    const v2 = await listedVet();
    const who = await farmerWithFlock();
    const other = await farmerWithFlock();
    const ids = [
      await booked(who, v.vetId, slotAt(11, '10:00')),
      await booked(who, v2.vetId, slotAt(11, '11:00')),
    ];
    for (const id of ids)
      await db.consultation.update({
        where: { id },
        data: {
          slotStart: new Date(Date.now() + 5 * 60_000),
          slotEnd: new Date(Date.now() + 35 * 60_000),
          blockedUntil: new Date(Date.now() + 35 * 60_000),
        },
      });
    const [id1 = '', id2 = ''] = ids;
    interface Join {
      sessionId: string;
      status: string;
      channel: string;
      uid: number;
      token: string;
      encryption: { key: string; salt: string };
    }
    const ring = (as: string, id: string, mode = 'VOICE') =>
      call(app, 'POST', `/vet/doctor/consultations/${id}/rtc/ring`, as, { mode });
    const farmerStep = (id: string, step: string, sessionId: string) =>
      call(app, 'POST', `/vet/consultations/${id}/rtc/${step}`, who.f, { sessionId });

    // Another farm's consult → 404; a chat-less mode check comes later.
    expect(
      (await call(app, 'POST', `/vet/consultations/${id1}/rtc/ring`, other.f, { mode: 'VOICE' }))
        .statusCode,
    ).toBe(404);

    // Two vets ring the same farmer at once: the database lets one ring, the other is BUSY.
    const [a, b] = await Promise.all([ring(v.doctor, id1), ring(v2.doctor, id2)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    const [won, lost] = a.statusCode === 201 ? [a, b] : [b, a];
    const [cid, vet] = a.statusCode === 201 ? [id1, v] : [id2, v2];
    expect(errorOf(lost).details?.reason).toBe('PEER_BUSY');
    expect(errorOf(lost).details?.attemptsLeft).toEqual({ VOICE: 2, VIDEO: 3 });
    const j = data<Join>(won);
    expect(j.status).toBe('RINGING');
    expect(j.channel).toMatch(/^[0-9a-f]{32}$/);
    expect(j.token).toContain(j.channel);
    expect(j.encryption.key).toMatch(/^[0-9a-f]{64}$/);

    // The farmer sees the ring on sync and answers: same key, another uid.
    const sync = data<{ rings: { sessionId: string }[] }>(
      await call(app, 'GET', '/vet/me/sync', who.f),
    );
    expect(sync.rings.map((r) => r.sessionId)).toContain(j.sessionId);
    const ans = data<Join>(await farmerStep(cid, 'join', j.sessionId));
    expect(ans.status).toBe('CONNECTED');
    expect(ans.encryption).toEqual(j.encryption);
    expect(ans.uid).not.toBe(j.uid);

    // Agora webhook: bad signature 401; the farmer leaving the channel ends the call; repeat = duplicate.
    const hook = (body: object, sig?: string) =>
      call(app, 'POST', '/vet/webhooks/rtc', null, body, {
        'agora-signature-v2':
          sig ?? createHmac('sha256', RTC_SECRET).update(JSON.stringify(body)).digest('hex'),
      });
    const left = {
      noticeId: `it-${TAG}-1`,
      eventType: 104,
      payload: { channelName: j.channel, uid: ans.uid, ts: Math.floor(Date.now() / 1000) + 5 },
    };
    expect((await hook(left, 'ab'.repeat(32))).statusCode).toBe(401);
    expect(data<{ outcome: string }>(await hook(left)).outcome).toBe('applied');
    expect(data<{ outcome: string }>(await hook(left)).outcome).toBe('duplicate');
    const ended = await db.rtcSession.findUniqueOrThrow({ where: { id: j.sessionId } });
    expect(ended.status).toBe('ENDED');
    expect(ended.connectedSec).toBeGreaterThan(0);
    expect(
      await db.rtcParticipant.count({ where: { sessionId: j.sessionId, state: { not: 'LEFT' } } }),
    ).toBe(0);

    // Attempts per mode: 3 declined VOICE rings use VOICE up; VIDEO still rings.
    for (let i = 0; i < 3; i += 1) {
      const r = data<Join>(await ring(vet.doctor, cid));
      expect(data<{ status: string }>(await farmerStep(cid, 'decline', r.sessionId)).status).toBe(
        'DECLINED',
      );
    }
    expect(errorOf(await ring(vet.doctor, cid)).details?.reason).toBe('CALL_ATTEMPTS_USED');
    expect(errorOf(await ring(vet.doctor, cid, 'VIDEO')).details?.reason).toBe('VIDEO_NOT_BOOKED');
    await db.consultation.update({ where: { id: cid }, data: { mode: 'VIDEO' } });
    const video = data<Join>(await ring(vet.doctor, cid, 'VIDEO'));
    // The caller hangs up before an answer: CANCELLED, not an attempt.
    expect(
      data<{ status: string }>(
        await call(app, 'POST', `/vet/doctor/consultations/${cid}/rtc/leave`, vet.doctor, {
          sessionId: video.sessionId,
        }),
      ).status,
    ).toBe('CANCELLED');

    // Ring timeout (the delayed job): a ring past its time becomes MISSED; a repeat does nothing.
    const missed = data<Join>(await ring(vet.doctor, cid, 'VIDEO'));
    await db.rtcSession.update({
      where: { id: missed.sessionId },
      data: { ringExpiresAt: new Date(Date.now() - 1000) },
    });
    const rtc = app.diContainer.resolve('rtcService');
    expect((await rtc.ringTimeout(missed.sessionId)).outcome).toBe('missed');
    expect((await rtc.ringTimeout(missed.sessionId)).outcome).toBe('ignored');
    expect(
      await rtc.attemptsLeft(
        cid,
        (await db.vet.findUniqueOrThrow({ where: { id: vet.vetId } })).userId ?? '',
      ),
    ).toEqual({
      VOICE: 0,
      VIDEO: 2,
    });

    // Completing the consult ends a live call (same transaction).
    expect(
      (await call(app, 'POST', `/vet/doctor/consultations/${cid}/start`, vet.doctor)).statusCode,
    ).toBe(200);
    const live = data<Join>(await ring(vet.doctor, cid, 'VIDEO'));
    expect(
      (await call(app, 'POST', `/vet/doctor/consultations/${cid}/complete`, vet.doctor, {}))
        .statusCode,
    ).toBe(200);
    const after = await db.rtcSession.findUniqueOrThrow({ where: { id: live.sessionId } });
    expect(after.status).toBe('CANCELLED');
    expect(after.endReason).toBe('CONSULT_COMPLETED');
  });
});
