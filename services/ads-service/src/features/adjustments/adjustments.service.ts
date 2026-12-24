import { isSuperAdmin } from '@farmx/common/auth';
import type { StatsRange } from '@farmx/common/stats';
import { type ApprovalSla, approvalSlaOf } from '@farmx/common/metrics';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istDay, toDateColumn } from '../../adapters/clock.js';
import { emitAdsEvent } from '../../adapters/events.js';
import { rupees, toPaise } from '../../adapters/money.js';
import { type Actor, SYSTEM_ACTOR } from '../audit/index.js';
import { type BookingRow, refundParts, taxBackOf } from '../bookings/index.js';
import { buyerOf } from '../invoices/index.js';
import type { VendorActor } from '../../middleware/guards.js';
import { taxInside, taxTaken, walletClosed } from '../wallet/index.js';
import type { AdjustmentListQuery, AdjustmentRow } from './adjustments.repository.js';

type StaffActor = Actor & { userId: string };

type Deps = Pick<
  Cradle,
  | 'adjustmentsRepository'
  | 'runInTransaction'
  | 'auditService'
  | 'advertisersService'
  | 'bookingsService'
  | 'walletService'
  | 'invoicesService'
  | 'paymentsService'
  | 'bookingsLifecycle'
  | 'config'
>;

export type CreateAdjustmentInput =
  | {
      kind: 'CREDIT';
      bookingId: string;
      amount: string;
      target: 'WALLET' | 'SOURCE';
      reason: string;
    }
  | { kind: 'WALLET_REFUND'; advertiserId: string; amount: string; reason: string };

export interface DecideInput {
  expectedVersion: number;
  note?: string;
}

export interface AdjustmentView {
  id: string;
  adjustmentNo: string;
  advertiserId: string;
  kind: AdjustmentRow['kind'];
  bookingId: string | null;
  amount: string;
  /** WALLET_REFUND, approved: GST already paid inside the amount, given back with it. */
  taxPaid: string;
  target: AdjustmentRow['target'];
  days: string[];
  reason: string;
  source: string | null;
  status: AdjustmentRow['status'];
  requestedBy: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  utr: string | null;
  paidBy: string | null;
  paidAt: string | null;
  cancelledBy: string | null;
  cancelledAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

const toView = ({ amountPaise, taxPaise, ...a }: AdjustmentRow): AdjustmentView => ({
  ...a,
  amount: rupees(amountPaise),
  taxPaid: rupees(taxPaise),
  days: a.days.map(fromDateColumn),
  decidedAt: iso(a.decidedAt),
  paidAt: iso(a.paidAt),
  cancelledAt: iso(a.cancelledAt),
  createdAt: a.createdAt.toISOString(),
  updatedAt: a.updatedAt.toISOString(),
});

const auditOf = (a: AdjustmentRow) => ({
  adjustmentNo: a.adjustmentNo,
  kind: a.kind,
  status: a.status,
  amount: rupees(a.amountPaise),
  target: a.target,
  bookingId: a.bookingId,
  utr: a.utr,
});

/** Bookings whose invoice can still be credited. */
const CREDITABLE = new Set([
  'PENDING_AUTHORIZATION',
  'PENDING_VALIDATION',
  'PENDING_CLINICAL',
  'RETURNED',
  'SCHEDULED',
  'LIVE',
  'PAUSED',
  'COMPLETED',
  'CANCELLED',
  'RELEASED',
  'REJECTED',
]);

/**
 * Money requests (D-73): a manual CREDIT on a paid booking (to the wallet or back to the card)
 * and a WALLET_REFUND (cash out by bank transfer). Ad Ops (`ads.adjust`) raises; Finance or Super
 * Admin (`ads.adjust_approve`), never the requester, approves, and the money moves in the same
 * transaction. Lock order: adjustment → booking → wallet → invoice.
 */
export class AdjustmentsService {
  constructor(private readonly deps: Deps) {}

  /** D-76 #74: ad credits and refunds waiting for a second person (one working day). */
  approvalSla(range: StatsRange): Promise<ApprovalSla> {
    return approvalSlaOf(
      range,
      (gte, lt) => this.deps.adjustmentsRepository.slaRows(gte, lt),
      this.deps.config.SLA_HOLIDAYS,
    );
  }

  /** Under-delivery incidents (reports / insights features). */
  get reportReads(): Pick<Cradle['adjustmentsRepository'], 'underDeliveryCount'> {
    return this.deps.adjustmentsRepository;
  }

  async list(query: AdjustmentListQuery): Promise<Paginated<AdjustmentView>> {
    const page = await this.deps.adjustmentsRepository.list(query);
    return { ...page, items: page.items.map(toView) };
  }

  async get(id: string): Promise<AdjustmentView> {
    const row = await this.deps.adjustmentsRepository.find(id);
    if (row === null) throw new NotFoundError('Money request');
    return toView(row);
  }

  async create(actor: StaffActor, input: CreateAdjustmentInput): Promise<AdjustmentView> {
    const amountPaise = toPaise(input.amount);
    if (input.kind === 'CREDIT' && amountPaise % 100n !== 0n)
      throw new ValidationError([{ path: 'amount', message: 'A credit is in whole rupees' }]);
    return this.deps.runInTransaction(async (tx) => {
      const repo = this.deps.adjustmentsRepository;
      let advertiserId: string;
      if (input.kind === 'CREDIT') {
        const b = await this.deps.bookingsService.lock(tx, input.bookingId);
        if (b === null) throw new NotFoundError('Booking');
        this.assertCreditable(b, amountPaise);
        if (
          input.target === 'SOURCE' &&
          (await this.deps.paymentsService.capturedOfBooking(tx, b.id)) === null
        )
          throw new ConflictError('This booking was not paid by card or UPI', {
            details: { reason: 'NO_SOURCE_PAYMENT' },
          });
        advertiserId = b.advertiserId;
      } else {
        advertiserId = input.advertiserId;
        await this.deps.advertisersService.get(advertiserId);
        const wallet = await this.deps.walletService.lock(tx, advertiserId);
        if (wallet.closedAt !== null) throw walletClosed();
        if (amountPaise > wallet.cashPaise)
          throw new ConflictError('More than the wallet cash', {
            details: { reason: 'INSUFFICIENT_FUNDS', cash: rupees(wallet.cashPaise) },
          });
      }
      const n = await repo.nextNumber(tx);
      const row = await repo.create(tx, {
        adjustmentNo: `ADJ-${istDay().slice(2, 4)}-${String(n).padStart(4, '0')}`,
        advertiserId,
        kind: input.kind,
        bookingId: input.kind === 'CREDIT' ? input.bookingId : null,
        amountPaise,
        target: input.kind === 'CREDIT' ? input.target : null,
        reason: input.reason,
        requestedBy: actor.userId,
      });
      await this.changed(tx, actor, row, null, 'adjustment.requested', input.reason);
      return toView(row);
    });
  }

  /** Approves and moves the money (CREDIT: credit note + wallet or card; WALLET_REFUND: cash out). */
  async approve(actor: StaffActor, id: string, input: DecideInput): Promise<AdjustmentView> {
    return this.deps.runInTransaction(async (tx) => {
      const a = await this.lockPending(tx, id, input.expectedVersion);
      if (a.requestedBy === actor.userId && !isSuperAdmin(actor))
        throw new ForbiddenError('Someone other than the requester must approve', {
          details: { reason: 'SAME_PERSON' },
        });
      let taxPaise = 0n;
      if (a.kind === 'CREDIT') await this.applyCredit(tx, actor, a);
      else if (a.kind === 'WALLET_REFUND') {
        const wallet = await this.deps.walletService.lock(tx, a.advertiserId);
        taxPaise = taxTaken(wallet, a.amountPaise, taxInside(a.amountPaise));
        await this.deps.walletService.post(tx, a.advertiserId, [
          {
            bucket: 'CASH',
            kind: 'PAYOUT',
            amountPaise: -a.amountPaise,
            taxPaise: -taxPaise,
            entryKey: `payout:${a.id}`,
            adjustmentId: a.id,
            reason: 'WALLET_REFUND',
            createdBy: actor.userId,
          },
        ]);
      } else if (a.bookingId !== null)
        await this.deps.bookingsLifecycle.createMakeGood(
          tx,
          a.bookingId,
          a.days.map(fromDateColumn),
          actor.userId,
        );
      const row = await this.deps.adjustmentsRepository.update(tx, a.id, {
        status: 'APPROVED',
        taxPaise,
        decidedBy: actor.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      });
      await this.changed(tx, actor, row, a, 'adjustment.approved', input.note ?? null);
      return toView(row);
    });
  }

  async reject(
    actor: StaffActor,
    id: string,
    input: DecideInput & { note: string },
  ): Promise<AdjustmentView> {
    return this.deps.runInTransaction(async (tx) => {
      const a = await this.lockPending(tx, id, input.expectedVersion);
      if (a.requestedBy === actor.userId && !isSuperAdmin(actor))
        throw new ForbiddenError('Withdraw your own request with cancel', {
          details: { reason: 'SAME_PERSON' },
        });
      const row = await this.deps.adjustmentsRepository.update(tx, a.id, {
        status: 'REJECTED',
        decidedBy: actor.userId,
        decidedAt: new Date(),
        decisionNote: input.note,
      });
      await this.changed(tx, actor, row, a, 'adjustment.rejected', input.note);
      return toView(row);
    });
  }

  /**
   * WALLET_REFUND only: the bank transfer was made (UTR from the bank statement). GST that was paid at
   * the top-up goes back with it, on a refund voucher (D-84).
   */
  async markPaid(
    actor: StaffActor,
    id: string,
    input: { expectedVersion: number; utr: string },
  ): Promise<AdjustmentView> {
    return this.deps.runInTransaction(async (tx) => {
      const a = await this.lockVersion(tx, id, input.expectedVersion);
      if (a.kind !== 'WALLET_REFUND' || a.status !== 'APPROVED')
        throw new ConflictError('Only an approved wallet refund can be marked paid', {
          details: { reason: 'NOT_PAYABLE', status: a.status },
        });
      if (a.taxPaise > 0n)
        await this.deps.invoicesService.issueVoucher(tx, {
          of: { adjustmentId: a.id },
          advertiserId: a.advertiserId,
          buyer: buyerOf(await this.deps.advertisersService.get(a.advertiserId)),
          amountPaise: a.amountPaise,
          taxPaise: a.taxPaise,
          createdBy: actor.userId,
        });
      const row = await this.deps.adjustmentsRepository.update(tx, a.id, {
        status: 'PAID',
        utr: input.utr,
        paidBy: actor.userId,
        paidAt: new Date(),
      });
      await this.changed(tx, actor, row, a, 'adjustment.paid', null);
      return toView(row);
    });
  }

  /**
   * PENDING_APPROVAL → CANCELLED (`ads.adjust` or `ads.adjust_approve`). An APPROVED, unpaid
   * wallet refund → CANCELLED needs `ads.adjust_approve` and puts the cash back in the wallet.
   */
  async cancel(
    actor: StaffActor,
    id: string,
    input: { expectedVersion: number; reason: string },
    can: { adjust: boolean; approve: boolean },
  ): Promise<AdjustmentView> {
    return this.deps.runInTransaction(async (tx) => {
      const a = await this.lockVersion(tx, id, input.expectedVersion);
      const unpaidRefund = a.kind === 'WALLET_REFUND' && a.status === 'APPROVED';
      if (a.status !== 'PENDING_APPROVAL' && !unpaidRefund)
        throw new ConflictError('This request can no longer be cancelled', {
          details: { reason: 'NOT_CANCELLABLE', status: a.status },
        });
      if (!can.adjust && !can.approve) throw new ForbiddenError();
      if (unpaidRefund) {
        if (!can.approve) throw new ForbiddenError('Finance cancels an approved wallet refund');
        await this.deps.walletService.post(tx, a.advertiserId, [
          {
            bucket: 'CASH',
            kind: 'PAYOUT',
            amountPaise: a.amountPaise,
            taxPaise: a.taxPaise,
            entryKey: `payout-cancel:${a.id}`,
            adjustmentId: a.id,
            reason: 'PAYOUT_CANCELLED',
            createdBy: actor.userId,
          },
        ]);
      }
      const row = await this.deps.adjustmentsRepository.update(tx, a.id, {
        status: 'CANCELLED',
        cancelledBy: actor.userId,
        cancelledAt: new Date(),
      });
      await this.changed(tx, actor, row, a, 'adjustment.cancelled', input.reason);
      return toView(row);
    });
  }

  /**
   * A request the system raises (under-delivery at settle). Same approval as any other: Finance
   * or a Super Admin decides it (no requester, so any approver may).
   */
  async raiseSystem(
    tx: Tx,
    input: {
      bookingId: string;
      advertiserId: string;
      amountPaise: bigint;
      target: 'WALLET' | 'SOURCE';
      reason: string;
      source: string;
    },
  ): Promise<void> {
    const repo = this.deps.adjustmentsRepository;
    const n = await repo.nextNumber(tx);
    const row = await repo.create(tx, {
      adjustmentNo: `ADJ-${istDay().slice(2, 4)}-${String(n).padStart(4, '0')}`,
      advertiserId: input.advertiserId,
      kind: 'CREDIT',
      bookingId: input.bookingId,
      amountPaise: input.amountPaise,
      target: input.target,
      reason: input.reason,
      source: input.source,
      requestedBy: null,
    });
    await this.changed(tx, SYSTEM_ACTOR, row, null, 'adjustment.requested', input.reason);
  }

  /**
   * The vendor takes free days instead of a pending under-delivery credit: the request becomes a
   * MAKE_GOOD (still waiting for Finance; seats are taken at approval).
   */
  async chooseMakeGood(
    vendor: VendorActor,
    bookingId: string,
    days: string[],
  ): Promise<AdjustmentView> {
    return this.deps.runInTransaction(async (tx) => {
      const repo = this.deps.adjustmentsRepository;
      const pending = await repo.pendingUnderDelivery(tx, bookingId);
      if (pending?.advertiserId !== vendor.advertiserId)
        throw new ConflictError('No under-delivery credit waits on this booking', {
          details: { reason: 'NO_MAKE_GOOD_DUE' },
        });
      const a = await this.lockPending(tx, pending.id, pending.version);
      const row = await repo.update(tx, a.id, {
        kind: 'MAKE_GOOD',
        days: days.map(toDateColumn),
        amountPaise: 0n,
        target: null,
      });
      const actor = { userId: vendor.userId, ip: vendor.ip, requestId: vendor.requestId ?? null };
      await this.changed(
        tx,
        actor,
        row,
        a,
        'adjustment.make_good_chosen',
        `Days: ${days.join(', ')}`,
      );
      return toView(row);
    });
  }

  /** Closing an advertiser waits for these. */
  countOpen(tx: Tx, advertiserId: string): Promise<number> {
    return this.deps.adjustmentsRepository.countOpen(tx, advertiserId);
  }

  // ── internals ──

  /** The booking's invoice id, when the booking can still be credited this much. */
  private assertCreditable(b: BookingRow, amountPaise: bigint): string {
    if (b.invoiceId === null || !CREDITABLE.has(b.status))
      throw new ConflictError('This booking has not been paid', {
        details: { reason: 'NOT_PAID' },
      });
    const left = b.totalPaise - b.refundedPaise;
    if (amountPaise > left)
      throw new ConflictError('More than is left to credit on this booking', {
        details: { reason: 'OVER_CREDIT', left: rupees(left) },
      });
    return b.invoiceId;
  }

  /**
   * Credit note for exactly the amount (GST split in the invoice's proportion, the remainder
   * when it is the last of it), then the cash to the wallet or back to the card / UPI.
   */
  private async applyCredit(tx: Tx, actor: StaffActor, a: AdjustmentRow): Promise<void> {
    const { bookingsService, invoicesService, walletService, paymentsService } = this.deps;
    if (a.bookingId === null) throw new Error('credit without a booking');
    const b = await bookingsService.lock(tx, a.bookingId);
    if (b === null) throw new NotFoundError('Booking');
    const invoiceId = this.assertCreditable(b, a.amountPaise);
    if (a.target === 'WALLET' || a.source !== null) await walletService.lock(tx, a.advertiserId);
    const billed = await invoicesService.lockInvoice(tx, invoiceId);
    const credited = await invoicesService.creditedParts(tx, invoiceId);
    const creditedTotal =
      credited.taxablePaise + credited.cgstPaise + credited.sgstPaise + credited.igstPaise;
    const last = a.amountPaise === billed.totalPaise - creditedTotal;
    const parts = refundParts({
      billed,
      credited,
      bonusUsedPaise: b.bonusUsedPaise,
      bonusRefundedPaise: b.bonusRefundedPaise,
      share: last ? 'REST' : { num: a.amountPaise, den: billed.totalPaise },
      // A system credit (under-delivery) gives back that share of the bonus too; manual ones cash only.
      withBonus: a.source !== null,
      ...(last ? {} : { exactTotalPaise: a.amountPaise }),
    });
    if (parts.totalPaise !== a.amountPaise)
      throw new ConflictError('More than is left on the invoice', {
        details: { reason: 'OVER_CREDIT', left: rupees(billed.totalPaise - creditedTotal) },
      });
    // Money back to the wallet keeps the GST that a top-up paid on it.
    const taxBack = a.target === 'WALLET' ? taxBackOf(parts, billed, credited) : 0n;
    const note = await invoicesService.issueCreditNote(tx, {
      invoiceId,
      parts,
      advanceTaxPaise: taxBack,
      reason: `${a.adjustmentNo}: ${a.reason}`.slice(0, 500),
      createdBy: actor.userId,
    });
    if (parts.bonusPaise > 0n)
      await walletService.post(tx, a.advertiserId, [
        {
          bucket: 'BONUS',
          kind: 'CREDIT',
          amountPaise: parts.bonusPaise,
          entryKey: `credit-bonus:${a.id}`,
          bookingId: b.id,
          invoiceId: note?.id ?? null,
          adjustmentId: a.id,
          reason: a.source ?? 'MANUAL_CREDIT',
          createdBy: actor.userId,
        },
      ]);
    await bookingsService.addRefunded(
      tx,
      b,
      a.amountPaise,
      parts.bonusPaise,
      'CREDIT_APPROVED',
      actor.userId,
      `${a.adjustmentNo} · ₹${rupees(a.amountPaise)} to ${a.target === 'WALLET' ? 'the ad wallet' : 'card / UPI'}`,
    );
    if (a.target === 'WALLET') {
      await walletService.post(tx, a.advertiserId, [
        {
          bucket: 'CASH',
          kind: 'CREDIT',
          amountPaise: a.amountPaise,
          taxPaise: taxBack,
          entryKey: `credit:${a.id}`,
          bookingId: b.id,
          invoiceId: note?.id ?? null,
          adjustmentId: a.id,
          reason: 'MANUAL_CREDIT',
          createdBy: actor.userId,
        },
      ]);
      return;
    }
    const payment = await paymentsService.capturedOfBooking(tx, b.id);
    if (payment === null)
      throw new ConflictError('This booking was not paid by card or UPI', {
        details: { reason: 'NO_SOURCE_PAYMENT' },
      });
    await paymentsService.refundToSource(tx, {
      payment,
      amountPaise: a.amountPaise,
      reason: 'MANUAL_CREDIT',
      requestedBy: actor.userId,
      correlationId: actor.requestId ?? a.id,
      adjustmentId: a.id,
      ...(note === null ? {} : { invoiceId: note.id }),
    });
  }

  private async lockVersion(tx: Tx, id: string, expectedVersion: number): Promise<AdjustmentRow> {
    const a = await this.deps.adjustmentsRepository.lock(tx, id);
    if (a === null) throw new NotFoundError('Money request');
    if (a.version !== expectedVersion)
      throw new ConflictError('Changed by someone else; reload and try again', {
        details: { reason: 'VERSION_CONFLICT', currentVersion: a.version },
      });
    return a;
  }

  private async lockPending(tx: Tx, id: string, expectedVersion: number): Promise<AdjustmentRow> {
    const a = await this.lockVersion(tx, id, expectedVersion);
    if (a.status !== 'PENDING_APPROVAL')
      throw new ConflictError('This request was already decided', {
        details: { reason: 'NOT_PENDING', status: a.status },
      });
    return a;
  }

  /** Audit row + `ads.adjustment_status_changed.v1` (notifications) in the same transaction. */
  private async changed(
    tx: Tx,
    actor: Actor,
    row: AdjustmentRow,
    before: AdjustmentRow | null,
    action: string,
    reason: string | null,
  ): Promise<void> {
    await this.deps.auditService.record(tx, actor, {
      action,
      targetType: 'adjustment',
      targetId: row.id,
      before: before === null ? null : auditOf(before),
      after: auditOf(row),
      reason,
    });
    await emitAdsEvent(
      tx,
      'ads.adjustment_status_changed.v1',
      {
        adjustmentId: row.id,
        adjustmentNo: row.adjustmentNo,
        advertiserId: row.advertiserId,
        kind: row.kind,
        from: before?.status ?? null,
        to: row.status,
        amountPaise: Number(row.amountPaise),
      },
      actor.requestId ?? row.id,
    );
  }
}
