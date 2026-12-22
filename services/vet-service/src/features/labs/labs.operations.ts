import { isSuperAdmin } from '@farmx/common/auth';
import { type StatsRange, istRange, sumCounts, toCounts } from '@farmx/common/stats';
import { NotFoundError } from '@farmx/common/errors';
import type { RunInTransaction } from '@farmx/database';

import type { PaymentClient } from '../../adapters/payment-client.js';
import { type Staff, staffActor } from '../../middleware/guards.js';
import { conflict, invalid } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { LabsRepository } from './labs.repository.js';
import { type ResultInput, computeResult } from './labs.rules.js';
import type { LabsService } from './labs.service.js';
import type { AdminLabMove, LabBookingStatus } from './labs.types.js';

const MOVE_FROM: Record<AdminLabMove, readonly LabBookingStatus[]> = {
  SAMPLE_COLLECTED: ['PICKUP_SCHEDULED'],
  AT_LAB: ['SAMPLE_COLLECTED'],
  TESTING: ['AT_LAB'],
  SAMPLE_REJECTED: ['PICKUP_SCHEDULED', 'SAMPLE_COLLECTED', 'AT_LAB'],
};
const STAMP: Partial<Record<AdminLabMove, 'collectedAt' | 'atLabAt' | 'testingAt'>> = {
  SAMPLE_COLLECTED: 'collectedAt',
  AT_LAB: 'atLabAt',
  TESTING: 'testingAt',
};
const ADMIN_CANCELLABLE: readonly LabBookingStatus[] = [
  'AWAITING_FARMER_CONSENT',
  'PENDING_PAYMENT',
  'PICKUP_SCHEDULED',
  'SAMPLE_REJECTED',
];

/**
 * Lab operations (admin / lab staff, `vets.labs`): tracking (collected → at lab with accession →
 * testing), kit dispatch, results (maker enters, a DIFFERENT checker releases → RESULT_READY),
 * cancel with refund, re-pickup of a rejected sample. Every step is audited and pushed to the farmer.
 */
export class LabsOperations {
  constructor(
    private readonly deps: {
      labsRepository: LabsRepository;
      labsService: LabsService;
      runInTransaction: RunInTransaction;
      auditService: AuditService;
      paymentClient: PaymentClient;
    },
  ) {}

  private get repo() {
    return this.deps.labsRepository;
  }

  /** Bookings created on India days `from` … `to`. */
  async stats(range: StatsRange) {
    const rows = await this.repo.stats(istRange(range));
    return {
      from: range.from,
      to: range.to,
      total: sumCounts(rows),
      byStatus: toCounts(rows.map((r) => ({ key: r.status, count: r.count }))),
    };
  }

  async list(q: { status?: LabBookingStatus; labId?: string; cursor?: string; limit: number }) {
    const rows = await this.repo.adminList({ ...q, take: q.limit + 1 });
    const page = rows.slice(0, q.limit);
    const items = await this.repo.items(page.map((b) => b.id));
    return {
      items: page.map((b) => ({
        bookingId: b.id,
        bookingNo: b.bookingNo,
        status: b.status,
        labName: b.labName,
        shedName: b.shedName,
        farmId: b.farmId,
        requestedBy: b.requestedBy,
        accessionNo: b.accessionNo,
        amount: b.amount.toFixed(2),
        tests: items.filter((i) => i.bookingId === b.id).map((i) => i.testName),
        createdAt: b.createdAt.toISOString(),
      })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async get(id: string) {
    const b = await this.repo.byId(id);
    if (b === null) throw new NotFoundError('Lab booking');
    const [view, events, results] = await Promise.all([
      this.deps.labsService.view(b),
      this.repo.events(id),
      this.repo.results([id]),
    ]);
    return {
      ...view,
      farmId: b.farmId,
      paymentId: b.paymentId,
      refundStatus: b.refundStatus,
      results: results.map((r) => ({
        itemId: r.itemId,
        status: r.status,
        data: r.data,
        remarks: r.remarks,
        enteredBy: r.enteredBy,
        releasedBy: r.releasedBy,
      })),
      events: events.map((e) => ({
        type: e.type,
        actorUserId: e.actorUserId,
        data: e.data,
        at: e.createdAt.toISOString(),
      })),
    };
  }

  /** POST /lab-bookings/{id}/status {to, accessionNo?, reason?}. */
  async move(
    staff: Staff,
    id: string,
    input: { to: AdminLabMove; accessionNo?: string; reason?: string },
  ) {
    if (input.to === 'AT_LAB' && input.accessionNo === undefined)
      throw invalid('body.accessionNo', 'is required when the sample reaches the lab');
    if (input.to === 'SAMPLE_REJECTED' && input.reason === undefined)
      throw invalid('body.reason', 'is required to reject a sample');
    const b = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.repo.lock(tx, id);
      if (cur === null) throw new NotFoundError('Lab booking');
      if (!MOVE_FROM[input.to].includes(cur.status))
        throw conflict('INVALID_TRANSITION', `A ${cur.status} booking cannot become ${input.to}`);
      if (input.to === 'SAMPLE_REJECTED')
        await this.deps.labsService.endInTx(
          tx,
          cur,
          'SAMPLE_REJECTED',
          input.reason ?? '',
          staff.userId,
        );
      else {
        const stamp = STAMP[input.to];
        await this.repo.move(tx, id, cur.status, input.to, {
          ...(stamp === undefined ? {} : { [stamp]: new Date() }),
          ...(input.accessionNo === undefined ? {} : { accessionNo: input.accessionNo }),
        });
        await this.repo.addEvent(tx, {
          bookingId: id,
          type: input.to,
          actorUserId: staff.userId,
          data: { accessionNo: input.accessionNo ?? null },
        });
        await this.deps.labsService.emitStatus(tx, cur, input.to, 'STAFF');
      }
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: `lab_booking.${input.to.toLowerCase()}`,
        targetType: 'lab_booking',
        targetId: id,
        farmId: cur.farmId,
        before: { status: cur.status },
        after: { status: input.to, accessionNo: input.accessionNo ?? null },
        reason: input.reason ?? null,
      });
      return cur;
    });
    this.deps.labsService.push(b, input.to);
    return this.get(id);
  }

  /** POST /lab-bookings/{id}/kit-dispatched: once, while the pickup is scheduled. */
  async kitDispatched(staff: Staff, id: string) {
    const b = await this.repo.byId(id);
    if (b === null) throw new NotFoundError('Lab booking');
    if ((await this.repo.setKitDispatched(id)).count === 0)
      throw conflict('NOT_DISPATCHABLE', `Kit already dispatched or booking is ${b.status}`);
    await this.deps.runInTransaction((tx) =>
      this.repo.addEvent(tx, { bookingId: id, type: 'KIT_DISPATCHED', actorUserId: staff.userId }),
    );
    return this.get(id);
  }

  /** PUT /lab-bookings/{id}/result {itemId, data, remarks?}: maker entry while TESTING (replaceable until released). */
  async putResult(
    staff: Staff,
    id: string,
    input: { itemId: string; data: ResultInput; remarks?: string },
  ) {
    const b = await this.repo.byId(id);
    if (b === null) throw new NotFoundError('Lab booking');
    if (b.status !== 'TESTING')
      throw conflict('NOT_TESTING', `Results are entered while TESTING (now ${b.status})`);
    const item = (await this.repo.items([id])).find((i) => i.id === input.itemId);
    if (item === undefined) throw invalid('body.itemId', 'is not a test of this booking');
    const data = computeResult(item.resultTemplate, item.resultConfig, input.data);
    await this.deps.runInTransaction(async (tx) => {
      if (
        !(await this.repo.putResult(tx, {
          bookingId: id,
          itemId: item.id,
          data,
          remarks: input.remarks ?? null,
          enteredBy: staff.userId,
        }))
      )
        throw conflict('RESULT_RELEASED', 'A released result cannot change');
      await this.repo.addEvent(tx, {
        bookingId: id,
        type: 'RESULT_ENTERED',
        actorUserId: staff.userId,
        data: { itemId: item.id },
      });
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'lab_result.enter',
        targetType: 'lab_result',
        targetId: item.id,
        farmId: b.farmId,
        after: data,
      });
    });
    return this.get(id);
  }

  /** POST /lab-bookings/{id}/result/release: every test entered, checker ≠ maker → RESULT_READY. */
  async release(staff: Staff, id: string) {
    const b = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.repo.lock(tx, id);
      if (cur === null) throw new NotFoundError('Lab booking');
      if (cur.status !== 'TESTING')
        throw conflict('NOT_TESTING', `A ${cur.status} booking has nothing to release`);
      const [items, results] = await Promise.all([
        this.repo.items([id], tx),
        this.repo.results([id], tx),
      ]);
      if (items.some((i) => !results.some((r) => r.itemId === i.id)))
        throw conflict('RESULTS_MISSING', 'Enter every test result first');
      if (!isSuperAdmin(staff) && results.some((r) => r.enteredBy === staff.userId))
        throw conflict('SAME_PERSON', 'The person who entered a result cannot release it');
      await this.repo.releaseResults(tx, id, staff.userId);
      await this.repo.move(tx, id, 'TESTING', 'RESULT_READY', { resultReadyAt: new Date() });
      await this.repo.addEvent(tx, {
        bookingId: id,
        type: 'RESULT_RELEASED',
        actorUserId: staff.userId,
      });
      await this.deps.labsService.emitStatus(tx, cur, 'RESULT_READY', 'STAFF');
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'lab_result.release',
        targetType: 'lab_booking',
        targetId: id,
        farmId: cur.farmId,
      });
      return cur;
    });
    this.deps.labsService.push(b, 'RESULT_READY');
    return this.get(id);
  }

  /** POST /lab-bookings/{id}/cancel {reason}: paid bookings are refunded in full. */
  async cancel(staff: Staff, id: string, reason: string) {
    const b = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.repo.lock(tx, id);
      if (cur === null) throw new NotFoundError('Lab booking');
      if (!ADMIN_CANCELLABLE.includes(cur.status))
        throw conflict('NOT_CANCELLABLE', `A ${cur.status} booking cannot be cancelled`);
      await this.deps.labsService.endInTx(tx, cur, 'CANCELLED', reason, staff.userId);
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'lab_booking.cancel',
        targetType: 'lab_booking',
        targetId: id,
        farmId: cur.farmId,
        before: { status: cur.status },
        reason,
      });
      return cur;
    });
    if (b.status === 'PENDING_PAYMENT' && b.paymentId !== null)
      await this.deps.paymentClient
        .cancel(b.paymentId, 'LAB_BOOKING_CANCELLED')
        .catch(() => 'NOT_CANCELLABLE');
    this.deps.labsService.push(b, 'CANCELLED');
    return this.get(id);
  }

  /** POST /lab-bookings/{id}/repickup {pickupSlotId}: a rejected sample, free re-collection. */
  async repickup(staff: Staff, id: string, pickupSlotId: string) {
    const slot = await this.repo.slotById(pickupSlotId);
    const b = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.repo.lock(tx, id);
      if (cur === null) throw new NotFoundError('Lab booking');
      if (cur.status !== 'SAMPLE_REJECTED')
        throw conflict('NOT_REJECTED', `A ${cur.status} booking needs no re-pickup`);
      if (slot?.labId !== cur.labId)
        throw invalid('body.pickupSlotId', 'is not a slot of this lab');
      if (!(await this.repo.takeSlot(tx, slot.id)))
        throw conflict('SLOT_FULL', 'This pickup slot is full or past');
      await this.repo.move(tx, id, 'SAMPLE_REJECTED', 'PICKUP_SCHEDULED', {
        pickupSlotId: slot.id,
        slotReleasedAt: null,
        scheduledAt: new Date(),
        collectedAt: null,
        atLabAt: null,
        testingAt: null,
        kitDispatchedAt: null,
      });
      await this.repo.addEvent(tx, {
        bookingId: id,
        type: 'REPICKUP',
        actorUserId: staff.userId,
        data: { pickupSlotId: slot.id },
      });
      await this.deps.labsService.emitStatus(tx, cur, 'PICKUP_SCHEDULED', 'STAFF');
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'lab_booking.repickup',
        targetType: 'lab_booking',
        targetId: id,
        farmId: cur.farmId,
      });
      return cur;
    });
    this.deps.labsService.push(b, 'PICKUP_SCHEDULED');
    return this.get(id);
  }
}
