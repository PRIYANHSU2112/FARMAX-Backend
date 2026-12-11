import { istToday } from '@farmx/common/stats';
import { randomUUID } from 'node:crypto';

import type { RunInTransaction, Tx } from '@farmx/database';
import type { Database } from '@farmx/database/client';
import type { FastifyInstance } from 'fastify';
import type Joi from 'joi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AddToCartSchema } from '../../src/features/dispensing/index.js';
import { NudgeListSchema } from '../../src/features/nudges/index.js';
import { RepeatPlanSchema } from '../../src/features/repeats/index.js';
import { WithdrawalListSchema } from '../../src/features/withdrawals/index.js';
import { addDays, todayIst } from '../../src/middleware/http.js';
import { bookingKit, slotAt } from './booking-kit.js';
import {
  DB_URL,
  buildTestApp,
  call,
  data,
  errorOf,
  farms,
  newProduct,
  orderCalls,
  outOfStock,
  staff,
} from './harness.js';

/**
 * D-63 phase 6 against Postgres: add-to-cart (rounding, substitution, USE_REPEAT_CYCLE), the
 * reservation saga (×10 race → 1 under the cap, replay, commit, reversal once + clamp, late commit,
 * RX_TERMINAL after a never-blocked cancel, sweep), auto-repeat (pay → direct order + per-cycle
 * reservation until the cut-off, skip, paid, cancel remaining), withdrawal tracker (dose double
 * tap, share → public page, clearance), reminder pop-up (dismiss / snooze).
 */
const suite = DB_URL === undefined ? describe.skip : describe;
const TOKEN = { 'x-internal-token': 'it-internal-token-0123456789abcdef0123456789' };

let app: FastifyInstance;
let db: Database;
let tx: RunInTransaction;
const kit = bookingKit(() => app, 'Shop');

const conforms = (schema: Joi.Schema, value: unknown) => {
  const { error } = schema.validate(value, { allowUnknown: false });
  expect(error?.message).toBeUndefined();
};

suite('vet-service phase 6: commerce (Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    db = app.diContainer.resolve('db');
    tx = app.diContainer.resolve('runInTransaction');
  });
  afterAll(async () => {
    await kit.cleanup(db);
    await app.close();
  });

  const dispensing = () => app.diContainer.resolve('dispensingService');
  const repeats = () => app.diContainer.resolve('repeatsService');

  /** Completed consult → issued Rx (12.160 kg of a 1 kg product unless overridden). */
  const issuedRx = async (
    over: Record<string, unknown> = {},
    variantId = newProduct().variantId,
  ) => {
    const v = await kit.listedVet();
    const who = await kit.farmerWithFlock();
    const consultationId = await kit.booked(who, v.vetId, slotAt(4, '10:00'));
    await kit.reslot(db, consultationId, -5, 25);
    expect(
      (await call(app, 'POST', `/vet/doctor/consultations/${consultationId}/start`, v.doctor))
        .statusCode,
    ).toBe(200);
    expect(
      (await call(app, 'POST', `/vet/doctor/consultations/${consultationId}/complete`, v.doctor))
        .statusCode,
    ).toBe(200);
    const draft = data<{ rxId: string; warnings: { type: string; lineNo: number | null }[] }>(
      await call(app, 'POST', '/vet/doctor/prescriptions', v.doctor, {
        farmId: who.farmId,
        consultationId,
        provisionalDiagnosis: 'Chronic respiratory disease (CRD)',
        flocks: [{ flockId: who.flockId }],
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
      }),
    );
    const res = await call(app, 'POST', `/vet/doctor/prescriptions/${draft.rxId}/issue`, v.doctor, {
      acknowledgements: draft.warnings.map((w) => ({
        type: w.type,
        ...(w.lineNo === null ? {} : { lineNo: w.lineNo }),
        overrideReason: 'Clinically indicated',
      })),
    });
    expect(res.statusCode).toBe(200);
    const item = await db.rxItem.findFirstOrThrow({ where: { rxId: draft.rxId } });
    return { ...v, ...who, rxId: draft.rxId, itemId: item.id, variantId };
  };

  type Issued = Awaited<ReturnType<typeof issuedRx>>;
  const reserve = (
    rx: Issued,
    packs: number,
    checkoutRef: string = randomUUID(),
    variantId = rx.variantId,
  ) =>
    call(
      app,
      'POST',
      '/internal/vet/rx/reservations',
      null,
      {
        checkoutRef,
        farmId: rx.farmId,
        userId: rx.f,
        ttlSeconds: 900,
        lines: [{ rxId: rx.rxId, rxItemId: rx.itemId, variantId, packs }],
      },
      TOKEN,
    );
  const confirmed = (orderId: string) =>
    tx((t: Tx) =>
      dispensing().onConfirmed(t, {
        orderId,
        orderNo: 'ORD-T',
        reservationId: null,
        confirmedAt: new Date().toISOString(),
        lines: [],
      }),
    );
  const cancelled = (
    orderId: string,
    eventId: string,
    scope: 'FULL' | 'PARTIAL',
    lines: { variantId: string; qty: number }[] = [],
  ) =>
    tx((t: Tx) =>
      dispensing().onStockRelease(
        t,
        { orderId, orderNo: 'ORD-T', reservationId: null, scope, lines, reasonCode: 'CANCELLED' },
        eventId,
      ),
    );
  const rxStatus = async (id: string) =>
    (await db.prescription.findUniqueOrThrow({ where: { id } })).status;

  it('add-to-cart: 12.160 kg → 13 × 1 kg linked to the Rx; out of stock → equivalent from another maker (recorded)', async () => {
    const rx = await issuedRx();
    const res = await call(app, 'POST', `/vet/prescriptions/${rx.rxId}/add-to-cart`, rx.f);
    expect(res.statusCode).toBe(200);
    const body = data<{
      banners: { type: string }[];
      lines: { packs: number; roundingQty: string }[];
    }>(res);
    conforms(AddToCartSchema, body);
    expect(body.banners[0]?.type).toBe('ADDED');
    expect(body.lines[0]).toMatchObject({ packs: 13, roundingQty: '0.840' });
    expect(orderCalls.cart.at(-1)?.lines).toEqual([
      { variantId: rx.variantId, qty: 13, rxId: rx.rxId, rxItemId: rx.itemId },
    ]);

    const own = newProduct({ genericName: `Tylosin ${randomUUID().slice(0, 4)}` });
    const other = newProduct({ genericName: own.genericName, manufacturerName: 'Other Maker' });
    const sub = await issuedRx({}, own.variantId);
    const farm = farms.get(sub.farmId);
    if (farm !== undefined)
      farms.set(sub.farmId, {
        ...farm,
        location: { ...farm.location, pinCode: '534001' },
      } as never);
    outOfStock.add(own.variantId);
    const s = data<{
      banners: { type: string }[];
      lines: { variantId: string; substituted: boolean }[];
    }>(await call(app, 'POST', `/vet/prescriptions/${sub.rxId}/add-to-cart`, sub.f));
    expect(s.banners[0]?.type).toBe('SUBSTITUTION');
    expect(s.lines[0]).toMatchObject({ variantId: other.variantId, substituted: true });
    expect(
      await db.rxSubstitution.count({ where: { rxId: sub.rxId, toVariantId: other.variantId } }),
    ).toBe(1);
    const foreign = await kit.farmerWithFlock();
    expect(
      (await call(app, 'POST', `/vet/prescriptions/${rx.rxId}/add-to-cart`, foreign.f)).statusCode,
    ).toBe(404);
  });

  it('reserve: ×10 parallel checkouts of 13 kg on a 12.160 kg Rx → exactly 1 (cap = +1 smallest pack); replay; no token → 401', async () => {
    const rx = await issuedRx();
    const race = await Promise.all(Array.from({ length: 10 }, () => reserve(rx, 13)));
    expect(race.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(
      race
        .filter((r) => r.statusCode === 409)
        .every((r) => errorOf(r).details?.reason === 'RX_CAP_EXCEEDED'),
    ).toBe(true);
    const ref = randomUUID();
    const other = await issuedRx();
    expect(data<{ replayed: boolean }>(await reserve(other, 2, ref)).replayed).toBe(false);
    expect(data<{ replayed: boolean }>(await reserve(other, 2, ref)).replayed).toBe(true);
    expect(await db.rxDispense.count({ where: { checkoutRef: ref } })).toBe(1);
    const rows = await db.rxDispense.findMany({ where: { checkoutRef: ref } });
    expect(rows[0]?.qty.toFixed(3)).toBe('2.000');
    expect((await call(app, 'POST', '/internal/vet/rx/reservations', null, {})).statusCode).toBe(
      401,
    );
  });

  it('commit → FULLY_DISPENSED; post-confirm cancel → REVERSED once (×3 same event) → ACTIVE; over-reversal clamped + queued', async () => {
    const rx = await issuedRx();
    const ref = randomUUID();
    await reserve(rx, 13, ref);
    await confirmed(ref);
    expect((await db.rxDispense.findFirstOrThrow({ where: { checkoutRef: ref } })).status).toBe(
      'COMMITTED',
    );
    expect(await rxStatus(rx.rxId)).toBe('FULLY_DISPENSED');
    const ev = randomUUID();
    for (let i = 0; i < 3; i += 1)
      await cancelled(ref, ev, 'PARTIAL', [{ variantId: rx.variantId, qty: 5 }]);
    const row = await db.rxDispense.findFirstOrThrow({ where: { checkoutRef: ref } });
    expect(row.reversedQty.toFixed(3)).toBe('5.000');
    expect(row.status).toBe('COMMITTED');
    expect(await rxStatus(rx.rxId)).toBe('PARTLY_DISPENSED');
    await cancelled(ref, randomUUID(), 'PARTIAL', [{ variantId: rx.variantId, qty: 20 }]);
    const after = await db.rxDispense.findFirstOrThrow({ where: { checkoutRef: ref } });
    expect(after).toMatchObject({ status: 'REVERSED' });
    expect(after.reversedQty.toFixed(3)).toBe('13.000');
    expect(
      await db.rxDispenseException.count({ where: { checkoutRef: ref, type: 'OVER_REVERSAL' } }),
    ).toBe(1);
    expect(await rxStatus(rx.rxId)).toBe('ACTIVE');
    await expect(
      db.$executeRawUnsafe(
        `UPDATE "vet_rx_dispenses" SET "reversedQty" = 1 WHERE "id" = '${after.id}'::uuid`,
      ),
    ).rejects.toThrow();
  });

  it('released then paid → LATE_COMMIT under the cap; over the cap → OVER_CAP_LATE_COMMIT exception', async () => {
    const rx = await issuedRx();
    const a = randomUUID();
    await reserve(rx, 6, a);
    expect(
      data<{ released: number }>(
        await call(app, 'POST', `/internal/vet/rx/reservations/${a}/release`, null, {}, TOKEN),
      ).released,
    ).toBe(1);
    await confirmed(a);
    expect((await db.rxDispense.findFirstOrThrow({ where: { checkoutRef: a } })).status).toBe(
      'COMMITTED',
    );
    const b = randomUUID();
    await reserve(rx, 7, b);
    await call(app, 'POST', `/internal/vet/rx/reservations/${b}/release`, null, {}, TOKEN);
    const c = randomUUID();
    await reserve(rx, 7, c);
    await confirmed(c);
    await confirmed(b);
    expect((await db.rxDispense.findFirstOrThrow({ where: { checkoutRef: b } })).status).toBe(
      'RELEASED',
    );
    expect(
      await db.rxDispenseException.count({
        where: { checkoutRef: b, type: 'OVER_CAP_LATE_COMMIT' },
      }),
    ).toBe(1);
  });

  it('cancel Rx while reserved → 200 (never blocked); new reservations 409; the late commit → RX_TERMINAL queue → resolve once', async () => {
    const rx = await issuedRx();
    const ref = randomUUID();
    await reserve(rx, 13, ref);
    expect(
      (
        await call(app, 'POST', `/vet/doctor/prescriptions/${rx.rxId}/cancel`, rx.doctor, {
          reason: 'Wrong diagnosis',
        })
      ).statusCode,
    ).toBe(200);
    expect(errorOf(await reserve(rx, 1)).details?.reason).toBe('RX_NOT_ACTIVE');
    await confirmed(ref);
    expect((await db.rxDispense.findFirstOrThrow({ where: { checkoutRef: ref } })).status).toBe(
      'RELEASED',
    );
    const ex = await db.rxDispenseException.findFirstOrThrow({
      where: { checkoutRef: ref, type: 'RX_TERMINAL' },
    });
    const admin = staff(['vets.view', 'vets.manage']);
    const list = data<{ id: string }[]>(
      await call(app, 'GET', '/admin/vet/dispense-exceptions?open=true&limit=100', admin),
    );
    expect(list.map((e) => e.id)).toContain(ex.id);
    // The order line is refunded automatically: an outage is retried, then refunded once; shipped → MANUAL.
    orderCalls.lineMode = 'down';
    await dispensing().refundLines();
    const waiting = await db.rxDispenseException.findUniqueOrThrow({ where: { id: ex.id } });
    expect(waiting).toMatchObject({ refundStatus: 'PENDING', refundAttempts: 1 });
    expect(waiting.refundNextAt?.getTime()).toBeGreaterThan(Date.now());
    orderCalls.lineMode = 'ok';
    await db.rxDispenseException.update({
      where: { id: ex.id },
      data: { refundNextAt: new Date(Date.now() - 1000) },
    });
    await Promise.all([dispensing().refundLines(), dispensing().refundLines()]);
    expect(await db.rxDispenseException.findUniqueOrThrow({ where: { id: ex.id } })).toMatchObject({
      refundStatus: 'REQUESTED',
      resolution: 'AUTO_REFUND: order line refunded',
    });
    const mine = orderCalls.lineRefunds.filter((r) => r.orderId === ref);
    expect(mine[0]).toMatchObject({
      sourceRef: `${ref}:${rx.itemId}`,
      lines: [{ variantId: rx.variantId, qty: 13 }],
    });
    expect(
      (
        await call(app, 'POST', `/admin/vet/dispense-exceptions/${ex.id}/resolve`, admin, {
          resolution: 'Again please',
        })
      ).statusCode,
    ).toBe(409);

    const rx2 = await issuedRx();
    const ref2 = randomUUID();
    await reserve(rx2, 13, ref2);
    await call(app, 'POST', `/vet/doctor/prescriptions/${rx2.rxId}/cancel`, rx2.doctor, {
      reason: 'Wrong diagnosis',
    });
    await confirmed(ref2);
    orderCalls.lineMode = 'shipped';
    await dispensing().refundLines();
    orderCalls.lineMode = 'ok';
    const manual = await db.rxDispenseException.findFirstOrThrow({ where: { checkoutRef: ref2 } });
    expect(manual).toMatchObject({ refundStatus: 'MANUAL', resolvedAt: null });
    expect(
      (
        await call(app, 'POST', `/admin/vet/dispense-exceptions/${manual.id}/resolve`, admin, {
          resolution: 'Refunded by support',
        })
      ).statusCode,
    ).toBe(200);

    {
      const day = istToday();
      const sla = data<{ entered: number; inSla: number; open: number }>(
        await call(app, 'GET', `/admin/vet/dispense-exceptions/sla?from=${day}&to=${day}`, admin),
      );
      expect(sla.inSla).toBeGreaterThanOrEqual(1);
    }
  });

  it('sweep: expired + order absent → released; expired but the order is alive (unpaid) → kept', async () => {
    const rx = await issuedRx();
    const gone = randomUUID();
    const alive = randomUUID();
    await reserve(rx, 3, gone);
    await reserve(rx, 3, alive);
    orderCalls.statuses.set(alive, 'PENDING_PAYMENT');
    await db.rxDispense.updateMany({
      where: { checkoutRef: { in: [gone, alive] } },
      data: { expiresAt: new Date(Date.now() - 3_600_000) },
    });
    await dispensing().sweep();
    expect((await db.rxDispense.findFirstOrThrow({ where: { checkoutRef: gone } })).status).toBe(
      'RELEASED',
    );
    expect((await db.rxDispense.findFirstOrThrow({ where: { checkoutRef: alive } })).status).toBe(
      'RESERVED',
    );
  });

  it('auto-repeat: plan + cycles at issue; pay → direct order (idempotent) + per-cycle reservation until the cut-off; not open → 409; skip; paid; cancel remaining', async () => {
    const rx = await issuedRx({ repeat: { everyDays: 7, totalCycles: 3 }, validDays: 30 });
    const plan = await db.repeatPlan.findUniqueOrThrow({ where: { rxId: rx.rxId } });
    const card = data<
      { rxId: string; repeat: { planId: string; sent: number; total: number } | null }[]
    >(
      await call(app, 'GET', `/vet/prescriptions?farmId=${rx.farmId}&filter=ALL&limit=20`, rx.f),
    ).find((c) => c.rxId === rx.rxId);
    expect(card?.repeat).toEqual({ planId: plan.id, sent: 0, total: 3 });
    expect(
      errorOf(await call(app, 'POST', `/vet/prescriptions/${rx.rxId}/add-to-cart`, rx.f)).details
        ?.reason,
    ).toBe('USE_REPEAT_CYCLE');

    const view = data<{ cycles: { cycleNo: number; status: string; dueOn: string }[] }>(
      await call(app, 'GET', `/vet/repeats/${plan.id}`, rx.f),
    );
    conforms(RepeatPlanSchema, view);
    expect(view.cycles.map((c) => c.dueOn)).toEqual([
      todayIst(),
      addDays(todayIst(), 7),
      addDays(todayIst(), 14),
    ]);

    const addressId = randomUUID();
    const pay = (n: number) =>
      call(app, 'POST', `/vet/repeats/${plan.id}/cycles/${String(n)}/pay`, rx.f, { addressId });
    const paid = data<{ order: { id: string }; replayed: boolean }>(await pay(1));
    expect(data<{ order: { id: string }; replayed: boolean }>(await pay(1))).toMatchObject({
      order: { id: paid.order.id },
      replayed: true,
    });
    const cycle1 = await db.repeatCycle.findUniqueOrThrow({
      where: { planId_cycleNo: { planId: plan.id, cycleNo: 1 } },
    });
    expect(cycle1).toMatchObject({
      status: 'ORDER_CREATED',
      orderId: paid.order.id,
      checkoutRef: paid.order.id,
    });
    expect(errorOf(await pay(3)).details?.reason).toBe('CYCLE_NOT_OPEN');

    // order-service reserves the cycle order: counted against cycle 1 only, alive until the cut-off.
    const lines = orderCalls.direct.get(paid.order.id)?.lines ?? [];
    expect(lines).toEqual([
      { variantId: rx.variantId, qty: 13, rxId: rx.rxId, rxItemId: rx.itemId },
    ]);
    expect((await reserve(rx, 13, paid.order.id)).statusCode).toBe(200);
    const res = await db.rxDispense.findFirstOrThrow({ where: { checkoutRef: paid.order.id } });
    expect(res.cycleNo).toBe(1);
    expect(res.expiresAt.getTime()).toBe(cycle1.cutoffAt.getTime());

    expect(
      data<{ cycles: { status: string }[] }>(
        await call(app, 'POST', `/vet/repeats/${plan.id}/cycles/2/skip`, rx.f),
      ).cycles[1]?.status,
    ).toBe('SKIPPED');
    expect(
      (await call(app, 'POST', `/vet/repeats/${plan.id}/cycles/2/skip`, rx.f)).statusCode,
    ).toBe(409);
    await tx((t: Tx) =>
      repeats().onPaid(t, {
        orderId: paid.order.id,
        orderNo: 'ORD-T',
        reservationId: null,
        paymentId: randomUUID(),
        amount: '1180.00',
      }),
    );
    expect((await db.repeatCycle.findUniqueOrThrow({ where: { id: cycle1.id } })).status).toBe(
      'PAID',
    );

    const nudges = data<{ items: { id: string; type: string }[] }>(
      await call(app, 'GET', `/vet/me/nudges?farmId=${rx.farmId}`, rx.f),
    );
    conforms(NudgeListSchema, nudges);
    const foreign = await kit.farmerWithFlock();
    expect((await call(app, 'GET', `/vet/repeats/${plan.id}`, foreign.f)).statusCode).toBe(404);

    const done = data<{ status: string; cycles: { status: string }[] }>(
      await call(app, 'POST', `/vet/repeats/${plan.id}/cancel-remaining`, rx.f),
    );
    expect(done.status).toBe('CANCELLED');
    expect(done.cycles.map((c) => c.status)).toEqual(['PAID', 'SKIPPED', 'CANCELLED']);
    expect(
      (
        await call(
          app,
          'POST',
          `/vet/consultations/holds`,
          rx.f,
          {
            farmId: rx.farmId,
            vetId: rx.vetId,
            mode: 'CHAT',
            flockId: rx.flockId,
            slotStart: slotAt(5, '11:00'),
            context: { repeatPlanId: randomUUID() },
          },
          { 'idempotency-key': `hold-${randomUUID()}` },
        )
      ).statusCode,
    ).toBe(404);
  });

  const repeatWithOrder = async () => {
    const rx = await issuedRx({ repeat: { everyDays: 7, totalCycles: 3 }, validDays: 30 });
    const plan = await db.repeatPlan.findUniqueOrThrow({ where: { rxId: rx.rxId } });
    const pay = () =>
      call(app, 'POST', `/vet/repeats/${plan.id}/cycles/1/pay`, rx.f, { addressId: randomUUID() });
    return { rx, plan, pay };
  };
  const cycleOf = (planId: string, cycleNo = 1) =>
    db.repeatCycle.findUniqueOrThrow({ where: { planId_cycleNo: { planId, cycleNo } } });

  it('cancel remaining (#25): the unpaid cycle order is cancelled in order-service; a paid one is left alone', async () => {
    const a = await repeatWithOrder();
    const orderId = data<{ order: { id: string } }>(await a.pay()).order.id;
    const done = data<{ status: string; cycles: { status: string }[] }>(
      await call(app, 'POST', `/vet/repeats/${a.plan.id}/cancel-remaining`, a.rx.f),
    );
    expect(done.status).toBe('CANCELLED');
    expect(done.cycles.map((c) => c.status)).toEqual(['CANCELLED', 'CANCELLED', 'CANCELLED']);
    expect(orderCalls.cancelled).toContain(orderId);

    const b = await repeatWithOrder();
    await b.pay();
    orderCalls.cancelResult = 'PAID';
    const paid = data<{ status: string; cycles: { status: string }[] }>(
      await call(app, 'POST', `/vet/repeats/${b.plan.id}/cancel-remaining`, b.rx.f),
    );
    orderCalls.cancelResult = 'CANCELLED';
    expect(paid.status).toBe('CANCELLED');
    expect(paid.cycles.map((c) => c.status)).toEqual(['PAID', 'CANCELLED', 'CANCELLED']);
    expect(errorOf(await b.pay()).details?.reason).toBe('PLAN_NOT_ACTIVE');
  });

  it('cancel while order-service is down → CANCELLING, no new payment; the retry job finishes it', async () => {
    const a = await repeatWithOrder();
    await a.pay();
    orderCalls.cancelResult = 'down';
    const res = data<{ status: string }>(
      await call(app, 'POST', `/vet/repeats/${a.plan.id}/cancel-remaining`, a.rx.f),
    );
    expect(res.status).toBe('CANCELLING');
    expect(errorOf(await a.pay()).details?.reason).toBe('PLAN_NOT_ACTIVE');
    await repeats().finishCancelling();
    expect((await db.repeatPlan.findUniqueOrThrow({ where: { id: a.plan.id } })).status).toBe(
      'CANCELLING',
    );
    orderCalls.cancelResult = 'CANCELLED';
    await repeats().finishCancelling();
    expect((await db.repeatPlan.findUniqueOrThrow({ where: { id: a.plan.id } })).status).toBe(
      'CANCELLED',
    );
    expect((await cycleOf(a.plan.id)).status).toBe('CANCELLED');
  });

  it('cancelling the Rx stops its repeat plan and the unpaid cycle order (never blocked by the reservation, #33)', async () => {
    const a = await repeatWithOrder();
    const orderId = data<{ order: { id: string } }>(await a.pay()).order.id;
    await reserve(a.rx, 13, orderId);
    expect(
      (
        await call(app, 'POST', `/vet/doctor/prescriptions/${a.rx.rxId}/cancel`, a.rx.doctor, {
          reason: 'Wrong diagnosis',
        })
      ).statusCode,
    ).toBe(200);
    expect((await db.repeatPlan.findUniqueOrThrow({ where: { id: a.plan.id } })).status).toBe(
      'CANCELLED',
    );
    expect(orderCalls.cancelled).toContain(orderId);
    expect((await db.rxDispense.findFirstOrThrow({ where: { checkoutRef: orderId } })).status).toBe(
      'RESERVED',
    );
  });

  it('race: the plan is stopped while a cycle order is being placed → the fresh order is cancelled, 409 CYCLE_CLOSED', async () => {
    const a = await repeatWithOrder();
    orderCalls.onPlace = async () => {
      await call(app, 'POST', `/vet/repeats/${a.plan.id}/cancel-remaining`, a.rx.f);
    };
    const res = await a.pay();
    orderCalls.onPlace = undefined;
    expect(errorOf(res).details?.reason).toBe('CYCLE_CLOSED');
    expect((await cycleOf(a.plan.id)).status).toBe('CANCELLED');
    const placedId = [...orderCalls.direct.values()].at(-1)?.id;
    expect(orderCalls.cancelled).toContain(placedId);
  });

  it('×8 parallel: pay, skip and cancel on one plan never deadlock or leave an open cycle on a stopped plan', async () => {
    const a = await repeatWithOrder();
    const res = await Promise.all([
      a.pay(),
      a.pay(),
      call(app, 'POST', `/vet/repeats/${a.plan.id}/cycles/2/skip`, a.rx.f),
      call(app, 'POST', `/vet/repeats/${a.plan.id}/cycles/1/skip`, a.rx.f),
      call(app, 'POST', `/vet/repeats/${a.plan.id}/cancel-remaining`, a.rx.f),
      call(app, 'POST', `/vet/repeats/${a.plan.id}/cancel-remaining`, a.rx.f),
      repeats().tick(),
      repeats().finishCancelling(),
    ]);
    for (const r of res)
      if (typeof r === 'object' && 'statusCode' in r) expect([200, 409]).toContain(r.statusCode);
    expect((await db.repeatPlan.findUniqueOrThrow({ where: { id: a.plan.id } })).status).toBe(
      'CANCELLED',
    );
    const open = await db.repeatCycle.count({
      where: { planId: a.plan.id, status: { in: ['SCHEDULED', 'ORDER_CREATED'] } },
    });
    expect(open).toBe(0);
  });

  it('nudges: an open repeat cycle shows; dismiss hides it; snooze in the past → 422', async () => {
    const rx = await issuedRx({ repeat: { everyDays: 10, totalCycles: 2 }, validDays: 30 });
    const list = async () =>
      data<{ items: { id: string; type: string }[] }>(
        await call(app, 'GET', `/vet/me/nudges?farmId=${rx.farmId}`, rx.f),
      ).items;
    const due = (await list()).find((n) => n.type === 'REPEAT_CYCLE_DUE');
    expect(due?.id).toMatch(/^cycle-/);
    expect(
      (
        await call(app, 'POST', `/vet/me/nudges/${due?.id ?? ''}/snooze`, rx.f, {
          until: new Date(Date.now() - 1000).toISOString(),
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (await call(app, 'POST', `/vet/me/nudges/${due?.id ?? ''}/dismiss`, rx.f)).statusCode,
    ).toBe(200);
    expect(
      (await call(app, 'POST', `/vet/me/nudges/${due?.id ?? ''}/dismiss`, rx.f)).statusCode,
    ).toBe(200);
    expect((await list()).some((n) => n.id === due?.id)).toBe(false);
    expect((await call(app, 'POST', '/vet/me/nudges/bogus/dismiss', rx.f)).statusCode).toBe(422);
  });

  it('withdrawal: card per medicine × flock; ×5 dose double tap → 1; share → public safe dates; clearance only after the last dose, once', async () => {
    const rx = await issuedRx();
    const list = data<{
      banner: { count: number };
      cards: { courseId: string; status: string; rxId: string }[];
    }>(await call(app, 'GET', `/vet/withdrawals?farmId=${rx.farmId}`, rx.f));
    conforms(WithdrawalListSchema, list);
    const card = list.cards.find((c) => c.rxId === rx.rxId);
    expect(card?.status).toBe('IN_WITHDRAWAL');
    const id = card?.courseId ?? '';
    const clear = () =>
      call(app, 'POST', `/vet/doctor/withdrawals/${id}/clearance`, rx.doctor, {
        note: 'Residue test negative',
      });
    expect(errorOf(await clear()).details?.reason).toBe('COURSE_RUNNING');
    await db.withdrawalCourse.update({
      where: { id },
      data: { startedOn: new Date(Date.parse(`${addDays(todayIst(), -20)}T00:00:00Z`)) },
    });
    expect(data<{ status: string }>(await clear()).status).toBe('CLEARANCE_LOGGED');
    expect(errorOf(await clear()).details?.reason).toBe('ALREADY_CLEARED');
    const taps = await Promise.all(
      Array.from({ length: 5 }, () => call(app, 'POST', `/vet/withdrawals/${id}/doses`, rx.f, {})),
    );
    expect(taps.every((t) => t.statusCode === 200)).toBe(true);
    expect(await db.doseLog.count({ where: { courseId: id } })).toBe(1);
    expect(
      (
        await call(app, 'POST', `/vet/withdrawals/${id}/doses`, rx.f, {
          date: addDays(todayIst(), 1),
        })
      ).statusCode,
    ).toBe(422);

    const share = data<{ url: string; whatsappText: string }>(
      await call(app, 'POST', '/vet/withdrawals/share', rx.f, {
        farmId: rx.farmId,
        courseIds: [id],
      }),
    );
    expect(share.whatsappText).toContain('eggs from');
    const token = share.url.split('/').at(-1) ?? '';
    const pub = data<{ courses: { shedName: string; meatSafeOn: string }[] }>(
      await call(app, 'GET', `/vet/public/safe-dates/${token}`, null),
    );
    expect(pub.courses).toHaveLength(1);
    expect(JSON.stringify(pub)).not.toContain(rx.farmId);
    expect((await call(app, 'GET', '/vet/public/safe-dates/bad.token.x', null)).statusCode).toBe(
      404,
    );
    const foreign = await kit.farmerWithFlock();
    expect(
      (
        await call(app, 'POST', '/vet/withdrawals/share', foreign.f, {
          farmId: foreign.farmId,
          courseIds: [id],
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (await call(app, 'POST', `/vet/withdrawals/${id}/doses`, foreign.f, {})).statusCode,
    ).toBe(404);
  });
});
