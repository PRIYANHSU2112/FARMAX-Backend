import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import {
  type PaymentVetServiceCapturedV1,
  type PaymentVetServiceFailedV1,
  type PaymentVetServiceRefundedV1,
  VET_EVENTS,
} from '@farmx/infra/events';

import { emitVetEvent } from '../../adapters/events.js';
import type { PaymentClient } from '../../adapters/payment-client.js';
import { canMove } from '../../adapters/transitions.js';
import { conflict } from '../../middleware/http.js';
import type { AvailabilityService } from '../availability/index.js';
import type { ChatService } from '../chat/index.js';
import type { RtcService } from '../rtc/index.js';
import { leavePush, type Push, type RealtimeService, rooms } from '../realtime/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetsService } from '../vets/index.js';
import type { ConsultationRow, ConsultationsRepository } from './consultations.repository.js';
import { NOTIFY_STATUSES, paiseOf } from './consultations.rules.js';
import { CONSULTATION_TRANSITIONS } from './consultations.transitions.js';
import type { ConsultationStatus, RefundReason } from './consultations.types.js';

export interface ConsultActor {
  type: 'FARMER' | 'VET' | 'STAFF' | 'SYSTEM';
  id: string | null;
}

export const SYSTEM_ACTOR: ConsultActor = { type: 'SYSTEM', id: null };

const minutes = (n: number) => n * 60_000;

/** consult.status to the consult room + the farmer; queue.updated when the instant queue changes. */
const statusPushes = (
  row: ConsultationRow,
  from: ConsultationStatus,
  reason: string | null,
): Push[] => {
  const data = {
    consultationId: row.id,
    consultNo: row.consultNo,
    from,
    status: row.status,
    vetId: row.vetId,
    slotStart: row.slotStart?.toISOString() ?? null,
    reason,
    // D-81: clients keep the newest status per consult by `at` (events may repeat or reorder).
    at: row.updatedAt.toISOString(),
  };
  const out: Push[] = [
    { room: rooms.consultation(row.id), event: 'consult.status', data },
    { room: rooms.user(row.farmerUserId), event: 'consult.status', data },
  ];
  if (from === 'WAITING' || row.status === 'WAITING')
    out.push({
      room: rooms.vetQueue(),
      event: 'queue.updated',
      data: { consultationId: row.id, status: row.status, mode: row.mode },
    });
  // D-81: a new (or requeued) instant request, anonymous, in the vet app QueueItem shape. One
  // room for every vet: the app shows it only when the mode is one of its own.
  if (row.status === 'WAITING' && from !== 'WAITING') {
    const flock = (row.flockSnapshot ?? {}) as {
      birdType?: string;
      currentCount?: number;
      ageDays?: number;
    };
    out.push({
      room: rooms.vetQueue(),
      event: 'queue.request',
      data: {
        consultId: row.id,
        no: row.consultNo,
        mode: row.mode,
        queuedAt: (row.firstQueuedAt ?? row.updatedAt).toISOString(),
        birdType: flock.birdType ?? null,
        birds: flock.currentCount ?? 0,
        ageDays: flock.ageDays ?? 0,
        question: row.observation ?? '',
        hasOrder: Boolean((row.context as { orderId?: string | null } | null)?.orderId),
        at: row.updatedAt.toISOString(),
      },
    });
  }
  return out;
};

/**
 * Consultation lifecycle (D-63 phase 3): the ONE place statuses change (conditional update +
 * event row + notification event, all in the caller's transaction), refund decisions (once per
 * consult, at the terminal state), the payment outcome consumer (incl. late capture) and the
 * timeout jobs. Side effects that call other services (cancel a payment intent) run after commit.
 */
export class ConsultationsLifecycle {
  constructor(
    private readonly deps: {
      consultationsRepository: ConsultationsRepository;
      runInTransaction: RunInTransaction;
      settingsService: SettingsService;
      vetsService: VetsService;
      availabilityService: AvailabilityService;
      paymentClient: PaymentClient;
      realtimeService: RealtimeService;
      chatService: ChatService;
      /** D-81 P4: ends a live in-app call when the consult leaves a callable status (optional in unit tests). */
      rtcService?: Pick<RtcService, 'endForConsult'>;
      logger: Logger;
    },
  ) {}

  private get repo() {
    return this.deps.consultationsRepository;
  }

  /**
   * c.status → `to` (conditional on the status read; null = it changed meanwhile). Illegal edges
   * → 409 INVALID_TRANSITION; system-only edges need their marker.
   */
  async move(
    tx: Tx,
    c: ConsultationRow,
    to: ConsultationStatus,
    actor: ConsultActor,
    opts: {
      data?: Parameters<ConsultationsRepository['transition']>[4];
      reason?: string | null;
      system?: string;
    } = {},
  ): Promise<ConsultationRow | null> {
    if (!canMove(CONSULTATION_TRANSITIONS, c.status, to, opts.system))
      throw conflict('INVALID_TRANSITION', `A ${c.status} consultation cannot become ${to}`, {
        status: c.status,
      });
    const row = await this.repo.transition(tx, c.id, c.status, to, {
      ...opts.data,
      statusReason: opts.reason?.slice(0, 300) ?? null,
    });
    if (row === null) return null;
    await this.repo.addEvent(tx, {
      consultationId: c.id,
      type: 'STATUS_CHANGED',
      fromStatus: c.status,
      toStatus: to,
      actorType: actor.type,
      actorId: actor.id,
      ...(opts.reason == null ? {} : { data: { reason: opts.reason.slice(0, 300) } }),
    });
    await this.deps.realtimeService.push(tx, statusPushes(row, c.status, opts.reason ?? null));
    await this.deps.rtcService?.endForConsult(tx, c.id, to);
    if (c.vetId !== null && row.vetId !== c.vetId)
      await this.vetLost(
        tx,
        row.id,
        c.vetId,
        to === 'WAITING' ? 'REQUEUED' : to,
        opts.reason ?? null,
      );
    if ((to === 'BOOKED' || to === 'ASSIGNED') && row.vetId !== null)
      await this.deps.chatService.postCard(
        tx,
        { farmId: row.farmId, vetId: row.vetId, farmerUserId: row.farmerUserId },
        {
          type: 'CONSULT_BOOKED',
          data: {
            consultationId: row.id,
            consultNo: row.consultNo,
            bookingType: row.bookingType,
            mode: row.mode,
            slotStart: row.slotStart?.toISOString() ?? null,
          },
        },
        row.id,
      );
    if (NOTIFY_STATUSES.has(to))
      await emitVetEvent(
        tx,
        VET_EVENTS.consultationStatusChanged,
        {
          consultationId: row.id,
          consultNo: row.consultNo,
          farmId: row.farmId,
          farmerUserId: row.farmerUserId,
          vetId: row.vetId,
          bookingType: row.bookingType,
          mode: row.mode,
          from: c.status,
          to,
          slotStart: row.slotStart?.toISOString() ?? null,
          reason: opts.reason?.slice(0, 300) ?? null,
          variantId: (row.context as { variantId?: string } | null)?.variantId ?? null,
        },
        `consult:${row.id}`,
      );
    return row;
  }

  /**
   * Refund decision (once per consultation; payment-service executes it and answers with
   * payment.vet_service_refunded.v1). sourceRef `consult:<id>:refund` dedups redeliveries there.
   */
  async requestRefund(
    tx: Tx,
    c: ConsultationRow,
    amount: string,
    reason: RefundReason,
    actor: ConsultActor,
    paymentId: string | null = c.paymentId,
  ): Promise<boolean> {
    if (paymentId === null) {
      this.deps.logger.error({ consultationId: c.id, reason }, 'refund without a payment id');
      return false;
    }
    if (!(await this.repo.markRefundRequested(tx, c.id, amount))) return false;
    await this.repo.addEvent(tx, {
      consultationId: c.id,
      type: 'REFUND_REQUESTED',
      actorType: actor.type,
      actorId: actor.id,
      data: { amount, reason },
    });
    await emitVetEvent(
      tx,
      VET_EVENTS.refundRequested,
      {
        sourceRef: `consult:${c.id}:refund`,
        paymentId,
        referenceType: 'CONSULTATION',
        referenceId: c.id,
        amountPaise: paiseOf(amount),
        reason: `${reason} ${c.consultNo}`,
        requestedBy: actor.id,
      },
      `consult:${c.id}`,
    );
    return true;
  }

  // ── payment outcomes (inside the inbox transaction) ──

  /**
   * payment.vet_service_captured.v1. PENDING_PAYMENT → BOOKED (scheduled) / WAITING (instant).
   * Late capture (#15 / #41 / #53): PAYMENT_FAILED scheduled → BOOKED only when the farmer has not
   * rebooked since `failedAt`, the vet is still bookable and the slot is free (savepoint + 23P01);
   * otherwise, and always for instant / cancelled / expired rows → full refund.
   */
  async onCaptured(tx: Tx, d: PaymentVetServiceCapturedV1, eventId: string): Promise<void> {
    if (d.referenceType !== 'CONSULTATION') return; // LAB_BOOKING → labs handler
    const c = await this.repo.lockById(tx, d.referenceId);
    const captured = (d.amountPaise / 100).toFixed(2);
    if (c === null) {
      this.deps.logger.error(
        { paymentId: d.paymentId },
        'captured vet payment has no consultation',
      );
      await emitVetEvent(
        tx,
        VET_EVENTS.refundRequested,
        {
          sourceRef: `payment:${d.paymentId}:orphan`,
          paymentId: d.paymentId,
          referenceType: 'CONSULTATION',
          referenceId: d.referenceId,
          amountPaise: d.amountPaise,
          reason: 'ORPHAN_PAYMENT',
          requestedBy: null,
        },
        eventId,
      );
      return;
    }
    if (c.paymentId === null) await this.repo.setPaymentId(c.id, d.paymentId, tx);
    const row = { ...c, paymentId: c.paymentId ?? d.paymentId };
    if (d.amountPaise !== paiseOf(row.fee.toFixed(2))) {
      await this.repo.addEvent(tx, {
        consultationId: c.id,
        type: 'PAYMENT_MISMATCH',
        actorType: 'SYSTEM',
        actorId: null,
        data: { capturedPaise: d.amountPaise, expectedPaise: d.expectedPaise },
      });
      if (row.status === 'PENDING_PAYMENT')
        await this.move(tx, row, 'PAYMENT_FAILED', SYSTEM_ACTOR, {
          data: { failedAt: new Date() },
          reason: 'Captured amount differs from the fee',
        });
      await this.requestRefund(tx, row, captured, 'AMOUNT_MISMATCH', SYSTEM_ACTOR, d.paymentId);
      return;
    }
    switch (row.status) {
      case 'PENDING_PAYMENT':
        if (row.bookingType === 'SCHEDULED') await this.move(tx, row, 'BOOKED', SYSTEM_ACTOR);
        else
          await this.move(tx, row, 'WAITING', SYSTEM_ACTOR, {
            data: { firstQueuedAt: row.firstQueuedAt ?? new Date() },
          });
        return;
      case 'PAYMENT_FAILED':
        return this.lateCapture(tx, row, captured, d.paymentId);
      case 'HOLD':
      case 'EXPIRED':
      case 'CANCELLED_BY_FARMER':
      case 'CANCELLED_BY_VET':
        await this.requestRefund(tx, row, captured, 'LATE_CAPTURE', SYSTEM_ACTOR, d.paymentId);
        return;
      default:
        // Already paid (BOOKED / WAITING / …): a duplicate capture of the same payment.
        return;
    }
  }

  private async lateCapture(
    tx: Tx,
    c: ConsultationRow,
    captured: string,
    paymentId: string,
  ): Promise<void> {
    const refund = () =>
      this.requestRefund(tx, c, captured, 'LATE_CAPTURE', SYSTEM_ACTOR, paymentId);
    if (c.bookingType === 'INSTANT' || c.vetId === null || c.slotStart === null) {
      await refund();
      return;
    }
    const rebooked =
      c.failedAt !== null &&
      (await this.repo.countOpenNewer(tx, c.farmerUserId, c.failedAt, c.id)) > 0;
    if (rebooked || c.slotStart.getTime() <= Date.now()) {
      await refund();
      return;
    }
    const vetId = c.vetId;
    const result = await this.repo.inSavepoint(tx, 'sp_late_capture', async () => {
      const vet = await this.deps.vetsService.lockKeyShare(tx, vetId);
      if (vet.status !== 'ACTIVE' || vet.held || c.slotEnd === null) return null;
      const offered = await this.deps.availabilityService.offersInTx(tx, vet, {
        start: c.slotStart ?? new Date(0),
        end: c.slotEnd,
        mode: c.mode,
      });
      if (!offered) return null;
      return this.move(tx, c, 'BOOKED', SYSTEM_ACTOR, {
        system: 'LATE_CAPTURE',
        reason: 'Payment arrived after the payment window',
      });
    });
    if (!result.ok || result.value === null) await refund();
  }

  /** payment.vet_service_failed.v1: only a FINAL failure ends PENDING_PAYMENT (retries are fine). */
  async onFailed(tx: Tx, d: PaymentVetServiceFailedV1): Promise<void> {
    if (d.referenceType !== 'CONSULTATION' || !d.final) return;
    const c = await this.repo.lockById(tx, d.referenceId);
    if (c?.status !== 'PENDING_PAYMENT') return;
    await this.move(tx, c, 'PAYMENT_FAILED', SYSTEM_ACTOR, {
      data: { failedAt: new Date() },
      reason: d.errorCode ?? 'Payment not completed',
    });
  }

  /** payment.vet_service_refunded.v1 → the refund outcome on the consultation. */
  async onRefunded(tx: Tx, d: PaymentVetServiceRefundedV1): Promise<void> {
    if (d.referenceType !== 'CONSULTATION') return;
    const n = await this.repo.setRefundOutcome(tx, d.referenceId, d.status);
    if (n.count === 0) return;
    await this.repo.addEvent(tx, {
      consultationId: d.referenceId,
      type: d.status === 'PROCESSED' ? 'REFUND_PROCESSED' : 'REFUND_FAILED',
      actorType: 'SYSTEM',
      actorId: null,
      data: { refundId: d.refundId, amountPaise: d.amountPaise, arn: d.arn, reason: d.reason },
    });
  }

  // ── jobs ──

  /** Every minute: holds, payment windows, instant queue, accepted-not-started, reminders. */
  async tick(): Promise<Record<string, number>> {
    const holds = (await this.repo.expireDueHolds(new Date())).count;
    return {
      holds,
      payments: await this.paymentTimeouts(),
      instant: await this.instantTimeouts(),
      assigned: await this.assignTimeouts(),
      reminders: await this.reminders(),
    };
  }

  /** Every 5 minutes: vets who never started a booked slot, idle sessions. */
  async sweep(): Promise<Record<string, number>> {
    return { noShows: await this.noShowSweep(), autoEnded: await this.autoEnd() };
  }

  /** PENDING_PAYMENT past paymentExpiresAt → PAYMENT_FAILED (+ failedAt), then void the intent. */
  async paymentTimeouts(now = new Date()): Promise<number> {
    const due = await this.repo.dueIds({
      status: 'PENDING_PAYMENT',
      paymentExpiresAt: { lte: now },
    });
    let n = 0;
    for (const { id } of due) {
      const moved = await this.settle(id, async (tx, c) => {
        if (c.status !== 'PENDING_PAYMENT' || (c.paymentExpiresAt ?? now) > now) return null;
        return this.move(tx, c, 'PAYMENT_FAILED', SYSTEM_ACTOR, {
          data: { failedAt: new Date() },
          reason: 'Payment window over',
        });
      });
      if (moved === null) continue;
      n += 1;
      if (moved.paymentId !== null)
        await this.voidPayment(moved.paymentId, 'Consult payment window over');
    }
    return n;
  }

  /** WAITING longer than instantMaxWaitMinutes since the FIRST queue time (#56) → TIMED_OUT + refund. */
  async instantTimeouts(now = new Date()): Promise<number> {
    const s = await this.deps.settingsService.snapshot();
    const cutoff = new Date(now.getTime() - minutes(s.instantMaxWaitMinutes));
    const due = await this.repo.dueIds({ status: 'WAITING', firstQueuedAt: { lte: cutoff } });
    let n = 0;
    for (const { id } of due) {
      const done = await this.settle(id, async (tx, c) => {
        if (c.status !== 'WAITING' || (c.firstQueuedAt ?? now) > cutoff) return null;
        const row = await this.move(tx, c, 'TIMED_OUT', SYSTEM_ACTOR, {
          reason: 'No vet was free in time',
        });
        if (row !== null)
          await this.requestRefund(tx, row, row.fee.toFixed(2), 'TIMED_OUT', SYSTEM_ACTOR);
        return row;
      });
      if (done !== null) n += 1;
    }
    return n;
  }

  /**
   * A vet no longer has this consult (requeued, reassigned, ended without them): their sockets
   * leave its room on every replica (D-81 realtime v2), and they hear why (`queue.requeued`).
   */
  async vetLost(
    tx: Tx,
    consultationId: string,
    vetId: string,
    why: string,
    reason: string | null,
  ): Promise<void> {
    const userId = (await this.deps.vetsService.briefs([vetId])).get(vetId)?.userId;
    if (userId == null) return;
    await this.deps.realtimeService.push(tx, [
      leavePush(userId, [rooms.consultation(consultationId)]),
      {
        room: rooms.user(userId),
        event: 'queue.requeued',
        data: { consultationId, why, reason },
      },
    ]);
  }

  /**
   * ASSIGNED not started within assignStartMinutes (#39): back to WAITING (vet + slots cleared,
   * attempts + 1, firstQueuedAt kept); at maxAssignAttempts → NO_SHOW_VET + refund.
   */
  async assignTimeouts(now = new Date()): Promise<number> {
    const s = await this.deps.settingsService.snapshot();
    const cutoff = new Date(now.getTime() - minutes(s.assignStartMinutes));
    const due = await this.repo.dueIds({ status: 'ASSIGNED', assignedAt: { lte: cutoff } });
    let n = 0;
    for (const { id } of due) {
      const done = await this.settle(id, async (tx, c) => {
        if (c.status !== 'ASSIGNED' || (c.assignedAt ?? now) > cutoff) return null;
        if (c.assignAttempts + 1 >= s.maxAssignAttempts) {
          const row = await this.move(tx, c, 'NO_SHOW_VET', SYSTEM_ACTOR, {
            data: { assignAttempts: { increment: 1 } },
            reason: 'Accepted but never started',
          });
          if (row !== null)
            await this.requestRefund(tx, row, row.fee.toFixed(2), 'NO_SHOW_VET', SYSTEM_ACTOR);
          return row;
        }
        return this.move(tx, c, 'WAITING', SYSTEM_ACTOR, {
          system: 'ASSIGN_TIMEOUT',
          data: {
            vetId: null,
            slotStart: null,
            slotEnd: null,
            blockedUntil: null,
            assignedAt: null,
            assignAttempts: { increment: 1 },
          },
          reason: 'The vet did not start in time; back in the queue',
        });
      });
      if (done !== null) n += 1;
    }
    return n;
  }

  /** BOOKED and never started noShowGraceMinutes after the slot start → NO_SHOW_VET + refund. */
  async noShowSweep(now = new Date()): Promise<number> {
    const s = await this.deps.settingsService.snapshot();
    const cutoff = new Date(now.getTime() - minutes(s.noShowGraceMinutes));
    const due = await this.repo.dueIds({ status: 'BOOKED', slotStart: { lte: cutoff } });
    let n = 0;
    for (const { id } of due) {
      const done = await this.settle(id, async (tx, c) => {
        if (c.status !== 'BOOKED' || c.slotStart === null || c.slotStart > cutoff) return null;
        const row = await this.move(tx, c, 'NO_SHOW_VET', SYSTEM_ACTOR, {
          reason: 'The vet did not start the consultation',
        });
        if (row !== null)
          await this.requestRefund(tx, row, row.fee.toFixed(2), 'NO_SHOW_VET', SYSTEM_ACTOR);
        return row;
      });
      if (done !== null) n += 1;
    }
    return n;
  }

  /**
   * IN_PROGRESS idle autoEndIdleMinutes past blockedUntil (#23 / #40): no vet activity at all
   * (no connected call, no vet message) → NO_SHOW_VET + refund; otherwise COMPLETED (autoEnded).
   */
  async autoEnd(now = new Date()): Promise<number> {
    const s = await this.deps.settingsService.snapshot();
    const cutoff = new Date(now.getTime() - minutes(s.autoEndIdleMinutes));
    const due = await this.repo.dueIds({
      status: 'IN_PROGRESS',
      blockedUntil: { lte: cutoff },
      OR: [{ lastVetActivityAt: null }, { lastVetActivityAt: { lte: cutoff } }],
    });
    let n = 0;
    for (const { id } of due) {
      const done = await this.settle(id, async (tx, c) => {
        if (c.status !== 'IN_PROGRESS' || c.blockedUntil === null || c.blockedUntil > cutoff)
          return null;
        if (c.lastVetActivityAt !== null && c.lastVetActivityAt > cutoff) return null;
        if (c.lastVetActivityAt === null) {
          const row = await this.move(tx, c, 'NO_SHOW_VET', SYSTEM_ACTOR, {
            data: { endedAt: new Date(), autoEnded: true },
            reason: 'No call connected and no vet message',
          });
          if (row !== null)
            await this.requestRefund(tx, row, row.fee.toFixed(2), 'NO_SHOW_VET', SYSTEM_ACTOR);
          return row;
        }
        const row = await this.move(tx, c, 'COMPLETED', SYSTEM_ACTOR, {
          data: { endedAt: new Date(), autoEnded: true },
          reason: 'Ended automatically after inactivity',
        });
        if (row?.vetId != null) await this.deps.vetsService.bumpConsultCount(tx, row.vetId);
        return row;
      });
      if (done !== null) n += 1;
    }
    return n;
  }

  /** BOOKED consults starting within reminderMinutesBefore → one reminder event each. */
  async reminders(now = new Date()): Promise<number> {
    const s = await this.deps.settingsService.snapshot();
    const until = new Date(now.getTime() + minutes(s.reminderMinutesBefore));
    const due = await this.repo.dueIds({
      status: 'BOOKED',
      reminderSentAt: null,
      slotStart: { gt: now, lte: until },
    });
    let n = 0;
    for (const { id } of due) {
      const sent = await this.settle(id, async (tx, c) => {
        if (c.vetId === null || c.slotStart === null) return null;
        if (!(await this.repo.claimReminder(tx, c.id, now))) return null;
        await emitVetEvent(
          tx,
          VET_EVENTS.consultationReminder,
          {
            consultationId: c.id,
            consultNo: c.consultNo,
            farmerUserId: c.farmerUserId,
            vetId: c.vetId,
            slotStart: c.slotStart.toISOString(),
            mode: c.mode,
            minutesBefore: s.reminderMinutesBefore,
            whatsapp: c.whatsappReminder,
          },
          `consult:${c.id}`,
        );
        return c;
      });
      if (sent !== null) n += 1;
    }
    return n;
  }

  /** Void an open payment intent (after commit). Captured meanwhile → the late-capture path. */
  async voidPayment(paymentId: string, reason: string): Promise<void> {
    try {
      await this.deps.paymentClient.cancel(paymentId, reason);
    } catch (err) {
      // payment-service also expires it at the same time; a later capture is refunded.
      this.deps.logger.warn({ err, paymentId }, 'could not cancel the vet payment intent');
    }
  }

  /** One row in its own transaction under FOR UPDATE; errors are logged, never thrown. */
  private async settle(
    id: string,
    work: (tx: Tx, c: ConsultationRow) => Promise<ConsultationRow | null>,
  ): Promise<ConsultationRow | null> {
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const c = await this.repo.lockById(tx, id);
        return c === null ? null : work(tx, c);
      });
    } catch (err) {
      this.deps.logger.error({ err, consultationId: id }, 'consultation job step failed');
      return null;
    }
  }
}
