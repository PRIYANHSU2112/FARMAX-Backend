import { NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import {
  type PaymentVetServiceCapturedV1,
  type PaymentVetServiceFailedV1,
  type PaymentVetServiceRefundedV1,
  VET_EVENTS,
} from '@farmx/infra/events';

import { emitVetEvent } from '../../adapters/events.js';
import type { FarmAccess } from '../../adapters/farm-access.js';
import type { FarmClient } from '../../adapters/farm-client.js';
import type { PaymentClient } from '../../adapters/payment-client.js';
import { createPdf, pdfWhen } from '../../adapters/pdf.js';
import type { Farmer, Staff } from '../../middleware/guards.js';
import { conflict, invalid } from '../../middleware/http.js';
import type { ClinicalService } from '../clinical/index.js';
import type { ConsultationsService } from '../consultations/index.js';
import type { FlocksService } from '../flocks/index.js';
import type { IdempotencyService } from '../idempotency/index.js';
import { type RealtimeService, rooms } from '../realtime/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetsService } from '../vets/index.js';
import type { BookingRow, ItemRow, LabsRepository, ResultRow } from './labs.repository.js';
import { DEFAULT_STEPS, displayStatusOf, resultLine, timelineOf } from './labs.rules.js';
import {
  type LabBookingInput,
  type LabBookingStatus,
  type LabRequestInput,
  type LabResultTemplate,
  SLOT_RELEASING,
} from './labs.types.js';

const paise = (amount: string) => Math.round(Number(amount) * 100);
/** Paid bookings (money captured): a cancel / rejection from here refunds in full. */
const PAID: readonly LabBookingStatus[] = [
  'PICKUP_SCHEDULED',
  'SAMPLE_COLLECTED',
  'AT_LAB',
  'TESTING',
  'SAMPLE_REJECTED',
];

/**
 * Lab bookings (D-63 phase 7; Figma Lab tests: Book, My tests, Details). Farmer bookings take a
 * pickup place and go to payment; vet requests hold the place during the consent window. Capacity
 * is `booked + 1 WHERE booked < capacity`, given back once by every terminal state (#32). Payment
 * outcomes arrive as payment.vet_service_*.v1 with referenceType LAB_BOOKING (#43); a capture after
 * a failure re-takes the place if it is still free, else refunds (#42).
 */
export class LabsService {
  constructor(
    private readonly deps: {
      labsRepository: LabsRepository;
      runInTransaction: RunInTransaction;
      idempotencyService: IdempotencyService;
      flocksService: FlocksService;
      consultationsService: ConsultationsService;
      clinicalService: ClinicalService;
      vetsService: VetsService;
      settingsService: SettingsService;
      realtimeService: RealtimeService;
      paymentClient: PaymentClient;
      farmClient: FarmClient;
      farmAccess: FarmAccess;
      logger: Logger;
    },
  ) {}

  private get repo() {
    return this.deps.labsRepository;
  }

  // ── farmer: book (Lab tests · Book) ──

  /** POST /labs/bookings (Idempotency-Key): pickup place + PENDING_PAYMENT + payment intent. */
  async book(farmer: Farmer, key: string, input: LabBookingInput) {
    await this.deps.farmAccess.require(farmer.userId, input.farmId, 'write');
    const flock = await this.deps.flocksService.snapshotFor(input.farmId, input.flockId);
    if (input.consultationId !== undefined) {
      const pair = await this.deps.consultationsService
        .pairOf(input.consultationId)
        .catch(() => null);
      if (pair?.farmId !== input.farmId)
        throw invalid('body.consultationId', 'is not a consultation of this farm');
    }
    const { tests, slot, lab, categories } = await this.checkTests(
      input.testIds,
      input.pickupSlotId,
      input.farmId,
    );
    const s = await this.deps.settingsService.snapshot();
    const amount = tests.reduce((n, t) => n + Number(t.price), 0).toFixed(2);
    const res = await this.deps.idempotencyService.run(
      { userId: farmer.userId, routeId: 'labs.book', key, request: input },
      201,
      async (tx) => {
        if (!(await this.repo.takeSlot(tx, slot.id)))
          throw conflict('SLOT_FULL', 'This pickup slot is full; pick another');
        const b = await this.repo.createBooking(tx, {
          bookingNo: await this.deps.consultationsService.nextDocNumber(tx, 'LT'),
          farmId: input.farmId,
          farmerUserId: farmer.userId,
          shedId: flock.shedId,
          flockId: flock.flockId,
          shedName: flock.snapshot.shedName,
          birdType: flock.snapshot.birdType,
          labId: lab.id,
          labName: lab.name,
          pickupSlotId: slot.id,
          requestedBy: 'FARMER',
          requestedByUserId: farmer.userId,
          consultationId: input.consultationId ?? null,
          amount,
          status: 'PENDING_PAYMENT',
          paymentExpiresAt: new Date(Date.now() + s.paymentWindowMinutes * 60_000),
        });
        await this.repo.createItems(tx, b.id, tests, categories);
        await this.repo.addEvent(tx, {
          bookingId: b.id,
          type: 'BOOKED',
          actorUserId: farmer.userId,
          data: { amount },
        });
        return { bookingId: b.id };
      },
    );
    return {
      ...(await this.withPayment(farmer.userId, res.body.bookingId)),
      replayed: res.replayed,
    };
  }

  /** POST /labs/bookings/{id}/pay: the payment intent again (idempotent per booking). */
  async pay(farmer: Farmer, id: string) {
    const b = await this.owned(farmer, id, 'write');
    if (b.status !== 'PENDING_PAYMENT')
      throw conflict('NOT_PAYABLE', `A ${b.status} booking takes no payment`);
    return this.withPayment(farmer.userId, id);
  }

  /** POST /labs/bookings/{id}/consent {decision}: a vet-requested test. */
  async consent(farmer: Farmer, id: string, decision: 'APPROVE' | 'DECLINE') {
    const b = await this.owned(farmer, id, 'write');
    const s = await this.deps.settingsService.snapshot();
    await this.deps.runInTransaction(async (tx) => {
      const cur = await this.repo.lock(tx, b.id);
      if (cur?.status !== 'AWAITING_FARMER_CONSENT')
        throw conflict('NOT_AWAITING_CONSENT', `The booking is ${cur?.status ?? 'gone'}`);
      if (decision === 'APPROVE') {
        await this.repo.move(tx, b.id, 'AWAITING_FARMER_CONSENT', 'PENDING_PAYMENT', {
          paymentExpiresAt: new Date(Date.now() + s.paymentWindowMinutes * 60_000),
        });
        await this.repo.addEvent(tx, {
          bookingId: b.id,
          type: 'CONSENT_APPROVED',
          actorUserId: farmer.userId,
        });
      } else
        await this.endInTx(tx, cur, 'DECLINED', 'Declined by the farmer', farmer.userId, 'FARMER');
    });
    this.push(b, decision === 'APPROVE' ? 'PENDING_PAYMENT' : 'DECLINED');
    return decision === 'APPROVE'
      ? this.withPayment(farmer.userId, id)
      : { booking: await this.detail(farmer, id), payment: null };
  }

  /** POST /labs/bookings/{id}/cancel: before collection (paid → full refund). */
  async cancel(farmer: Farmer, id: string) {
    const b = await this.owned(farmer, id, 'write');
    if (!(['PENDING_PAYMENT', 'PICKUP_SCHEDULED'] as LabBookingStatus[]).includes(b.status))
      throw conflict('NOT_CANCELLABLE', `A ${b.status} booking cannot be cancelled`);
    await this.deps.runInTransaction(async (tx) => {
      const cur = await this.repo.lock(tx, id);
      if (cur === null || (cur.status !== 'PENDING_PAYMENT' && cur.status !== 'PICKUP_SCHEDULED'))
        throw conflict('NOT_CANCELLABLE', 'The booking moved on; reload');
      await this.endInTx(tx, cur, 'CANCELLED', 'Cancelled by the farmer', farmer.userId, 'FARMER');
    });
    if (b.status === 'PENDING_PAYMENT' && b.paymentId !== null)
      await this.deps.paymentClient
        .cancel(b.paymentId, 'LAB_BOOKING_CANCELLED')
        .catch(() => 'NOT_CANCELLABLE');
    this.push(b, 'CANCELLED');
    return this.detail(farmer, id);
  }

  // ── farmer: read (My tests, Details) ──

  /** GET /labs/bookings?farmId&category: lab bookings + field visits ("My tests"). */
  async list(
    farmer: Farmer,
    q: { farmId: string; category?: string; cursor?: string; limit: number },
  ) {
    await this.deps.farmAccess.require(farmer.userId, q.farmId, 'read');
    const rows = await this.repo.listForFarm(q.farmId, q.cursor, q.limit + 1);
    const page = rows.slice(0, q.limit);
    const [items, results, slots] = await Promise.all([
      this.repo.items(page.map((b) => b.id)),
      this.repo.results(page.map((b) => b.id)),
      this.slotsOf(page),
    ]);
    const cards = page
      .map((b) => {
        const its = items.filter((i) => i.bookingId === b.id);
        if (
          q.category !== undefined &&
          !its.some((i) => i.categoryName.toLowerCase() === q.category?.toLowerCase())
        )
          return null;
        const slot = slots.get(b.pickupSlotId);
        const released = results.filter((r) => r.bookingId === b.id && r.status === 'RELEASED');
        return {
          kind: 'LAB_BOOKING' as const,
          bookingId: b.id,
          bookingNo: b.bookingNo,
          title: its.map((i) => i.testName).join(', '),
          labName: b.labName,
          pickupWindow:
            slot === undefined
              ? null
              : { startsAt: slot.startsAt.toISOString(), endsAt: slot.endsAt.toISOString() },
          shedName: b.shedName,
          sampleNote: its
            .map((i) => i.sampleType)
            .filter((v, i, a) => a.indexOf(v) === i)
            .join(', '),
          status: b.status,
          displayStatus: displayStatusOf(b.status),
          resultLine: released.length === 0 ? null : this.lineOf(its, released),
        };
      })
      .filter((c) => c !== null);
    const visits =
      q.cursor === undefined && q.category === undefined
        ? await this.deps.clinicalService.fieldVisitsOfFarm(q.farmId)
        : [];
    return {
      items: [
        ...visits.map((v) => ({
          kind: 'FIELD_VISIT' as const,
          ...v,
          displayStatus:
            v.status === 'CONDITIONAL' ? ('CONDITIONAL' as const) : ('BOOKED' as const),
        })),
        ...cards,
      ],
      readyCount: cards.filter((c) => c.displayStatus === 'READY').length,
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /** GET /labs/bookings/{id}: tracking + released results. Viewing a ready result completes it. */
  async detail(farmer: Farmer, id: string) {
    const b = await this.owned(farmer, id, 'read');
    if (b.status === 'RESULT_READY') {
      await this.repo.markViewed(b.id);
      await this.deps.runInTransaction((tx) =>
        this.repo.move(tx, b.id, 'RESULT_READY', 'COMPLETED'),
      );
    }
    return this.view((await this.repo.byId(id)) ?? b);
  }

  /** GET /labs/bookings/{id}/report.pdf ("Download Official PDF Certificate"). */
  async reportPdf(
    farmer: Farmer,
    id: string,
  ): Promise<{ pdf: Buffer; etag: string; fileName: string }> {
    const b = await this.owned(farmer, id, 'read');
    if (b.status !== 'RESULT_READY' && b.status !== 'COMPLETED')
      throw conflict('RESULT_NOT_READY', 'The report is not released yet');
    const [items, results] = await Promise.all([
      this.repo.items([b.id]),
      this.repo.results([b.id]),
    ]);
    const last = results.reduce((t, r) => Math.max(t, r.releasedAt?.getTime() ?? 0), 0);
    const p = createPdf(`Lab report ${b.bookingNo}`, new Date(last));
    p.header('Lab report', b.bookingNo, `${b.labName} · accession ${b.accessionNo ?? '—'}`);
    p.rows([
      ['Shed', b.shedName],
      ['Flock', b.birdType],
      ['Collected', pdfWhen(b.collectedAt?.toISOString())],
      ['Released', pdfWhen(new Date(last).toISOString())],
    ]);
    for (const i of items) {
      const r = results.find((x) => x.itemId === i.id && x.status === 'RELEASED');
      p.section(i.testName);
      p.paragraph(r === undefined ? 'No result' : resultLine(i.resultTemplate, r.data));
      if (r !== undefined) p.rows(this.pdfRows(i.resultTemplate, r.data));
      if (r?.remarks != null) p.paragraph(r.remarks, { muted: true });
    }
    p.footer('Released by the lab after maker-checker review. FarmX Vet.');
    p.doc.end();
    return {
      pdf: await p.done,
      etag: `"lab-${b.id}-${String(last)}"`,
      fileName: `${b.bookingNo}.pdf`,
    };
  }

  // ── doctor ──

  /** POST /vet/doctor/labs/requests: the farmer must approve (consent window, slot held). */
  async request(staff: Staff, input: LabRequestInput) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const pair = await this.pairForRequest(vet.id, input);
    await this.deps.clinicalService.requirePatient(vet.id, pair.farmId);
    const flock = await this.deps.flocksService.snapshotFor(pair.farmId, input.flockId);
    const { tests, slot, lab, categories } = await this.checkTests(
      input.testIds,
      input.pickupSlotId,
      pair.farmId,
    );
    const s = await this.deps.settingsService.snapshot();
    const consentBy = Math.min(
      Date.now() + s.labConsentHours * 3_600_000,
      slot.startsAt.getTime() - 60 * 60_000,
    );
    if (consentBy <= Date.now())
      throw invalid('body.pickupSlotId', 'leaves the farmer no time to approve');
    const amount = tests.reduce((n, t) => n + Number(t.price), 0).toFixed(2);
    const id = await this.deps.runInTransaction(async (tx) => {
      if (!(await this.repo.takeSlot(tx, slot.id)))
        throw conflict('SLOT_FULL', 'This pickup slot is full; pick another');
      const b = await this.repo.createBooking(tx, {
        bookingNo: await this.deps.consultationsService.nextDocNumber(tx, 'LT'),
        farmId: pair.farmId,
        farmerUserId: pair.farmerUserId,
        shedId: flock.shedId,
        flockId: flock.flockId,
        shedName: flock.snapshot.shedName,
        birdType: flock.snapshot.birdType,
        labId: lab.id,
        labName: lab.name,
        pickupSlotId: slot.id,
        requestedBy: 'VET',
        requestedByUserId: staff.userId,
        vetId: vet.id,
        consultationId: input.consultationId ?? null,
        note: input.note ?? null,
        amount,
        status: 'AWAITING_FARMER_CONSENT',
        consentExpiresAt: new Date(consentBy),
      });
      await this.repo.createItems(tx, b.id, tests, categories);
      await this.repo.addEvent(tx, {
        bookingId: b.id,
        type: 'REQUESTED_BY_VET',
        actorUserId: staff.userId,
        data: { amount },
      });
      await this.emitStatus(tx, b, 'AWAITING_FARMER_CONSENT', 'STAFF', null);
      return b.id;
    });
    const b = await this.repo.byId(id);
    if (b === null) throw new NotFoundError('Lab booking');
    this.push(b, 'AWAITING_FARMER_CONSENT');
    return this.view(b);
  }

  /** From an own consult, or (D-81) straight from a patient farm (farmer = the farm owner). */
  private async pairForRequest(vetId: string, input: LabRequestInput) {
    if (input.consultationId !== undefined) {
      const pair = await this.deps.consultationsService
        .pairOf(input.consultationId)
        .catch(() => null);
      if (pair?.vetId !== vetId) throw new NotFoundError('Consultation');
      return pair;
    }
    const farmId = input.farmId ?? '';
    await this.deps.clinicalService.requirePatient(vetId, farmId);
    const farm = await this.deps.farmClient.view(farmId);
    if (farm === null) throw new NotFoundError('Patient');
    return { farmId, vetId, farmerUserId: farm.owner.userId };
  }

  /** D-81 vet app: the vet's lab bookings (newest first) with items and released results. */
  async appForVet(vetId: string, take: number) {
    const rows = await this.repo.listForVet(vetId, take);
    const ids = rows.map((r) => r.id);
    if (ids.length === 0) return { rows, items: [], results: [], slots: new Map<string, Date>() };
    const [items, results, slots] = await Promise.all([
      this.repo.items(ids),
      this.repo.results(ids),
      this.repo.slotsByIds([...new Set(rows.map((r) => r.pickupSlotId))]),
    ]);
    return {
      rows,
      items,
      results: results.filter((r) => r.status === 'RELEASED'),
      slots: new Map(slots.map((s) => [s.id, s.startsAt])),
    };
  }

  /** D-81 POST /vet/doctor/labs/requests/{id}/seen: the vet opened the result (idempotent). */
  async markSeen(staff: Staff, id: string): Promise<{ seen: true }> {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const b = await this.repo.byId(id);
    if (b?.vetId !== vet.id) throw new NotFoundError('Lab booking');
    await this.repo.markVetSeen(id);
    return { seen: true };
  }

  // ── payment outcomes (inside the inbox transaction) ──

  async onCaptured(tx: Tx, d: PaymentVetServiceCapturedV1, eventId: string): Promise<void> {
    if (d.referenceType !== 'LAB_BOOKING') return;
    const b = await this.repo.lock(tx, d.referenceId);
    if (b === null) {
      await this.refundEvent(
        tx,
        {
          sourceRef: `payment:${d.paymentId}:orphan`,
          paymentId: d.paymentId,
          id: d.referenceId,
          paise: d.amountPaise,
          reason: 'ORPHAN_PAYMENT',
        },
        eventId,
      );
      return;
    }
    await this.repo.setPaymentId(tx, b.id, d.paymentId);
    const row = { ...b, paymentId: b.paymentId ?? d.paymentId };
    if (d.amountPaise !== paise(b.amount.toFixed(2))) {
      await this.repo.addEvent(tx, {
        bookingId: b.id,
        type: 'PAYMENT_MISMATCH',
        actorUserId: null,
        data: { capturedPaise: d.amountPaise },
      });
      await this.refundInTx(tx, row, (d.amountPaise / 100).toFixed(2), 'PAYMENT_MISMATCH', null);
      return;
    }
    if (b.status === 'PENDING_PAYMENT') {
      await this.repo.move(tx, b.id, 'PENDING_PAYMENT', 'PICKUP_SCHEDULED', {
        scheduledAt: new Date(),
      });
      await this.repo.addEvent(tx, { bookingId: b.id, type: 'PAID', actorUserId: null });
      await this.emitStatus(tx, b, 'PICKUP_SCHEDULED', 'SYSTEM');
      return;
    }
    if (b.status === 'PAYMENT_FAILED') {
      // Late capture (#42): the place is taken again only if the slot is still ahead and not full.
      if (await this.repo.takeSlot(tx, b.pickupSlotId)) {
        await this.repo.move(tx, b.id, 'PAYMENT_FAILED', 'PICKUP_SCHEDULED', {
          scheduledAt: new Date(),
          slotReleasedAt: null,
        });
        await this.repo.addEvent(tx, {
          bookingId: b.id,
          type: 'LATE_CAPTURE_BOOKED',
          actorUserId: null,
        });
        await this.emitStatus(tx, b, 'PICKUP_SCHEDULED', 'SYSTEM');
        return;
      }
    }
    await this.refundInTx(tx, row, b.amount.toFixed(2), `LATE_CAPTURE_${b.status}`, null);
  }

  async onFailed(tx: Tx, d: PaymentVetServiceFailedV1): Promise<void> {
    if (d.referenceType !== 'LAB_BOOKING' || !d.final) return;
    const b = await this.repo.lock(tx, d.referenceId);
    if (b?.status === 'PENDING_PAYMENT')
      await this.endInTx(tx, b, 'PAYMENT_FAILED', d.errorReason ?? 'Payment failed', null);
  }

  async onRefunded(tx: Tx, d: PaymentVetServiceRefundedV1): Promise<void> {
    if (d.referenceType !== 'LAB_BOOKING') return;
    await this.repo.setRefundOutcome(tx, d.referenceId, d.status);
    await this.repo.addEvent(tx, {
      bookingId: d.referenceId,
      type: `REFUND_${d.status}`,
      actorUserId: null,
      data: { refundId: d.refundId },
    });
  }

  // ── jobs ──

  /** Every minute: unpaid past the window → PAYMENT_FAILED; consent past its time → DECLINED (EXPIRED). */
  async tick(now = new Date()): Promise<{ paymentFailed: number; consentExpired: number }> {
    let paymentFailed = 0;
    let consentExpired = 0;
    for (const { id } of await this.repo.duePayment(now)) {
      const b = await this.deps.runInTransaction(async (tx) => {
        const cur = await this.repo.lock(tx, id);
        if (
          cur?.status !== 'PENDING_PAYMENT' ||
          (cur.paymentExpiresAt?.getTime() ?? 0) > now.getTime()
        )
          return null;
        await this.endInTx(tx, cur, 'PAYMENT_FAILED', 'PAYMENT_TIMEOUT', null);
        return cur;
      });
      if (b === null) continue;
      paymentFailed += 1;
      if (b.paymentId !== null)
        await this.deps.paymentClient
          .cancel(b.paymentId, 'LAB_PAYMENT_TIMEOUT')
          .catch(() => 'NOT_CANCELLABLE');
    }
    for (const { id } of await this.repo.dueConsent(now)) {
      const done = await this.deps.runInTransaction(async (tx) => {
        const cur = await this.repo.lock(tx, id);
        if (cur?.status !== 'AWAITING_FARMER_CONSENT') return false;
        await this.endInTx(tx, cur, 'DECLINED', 'EXPIRED', null);
        return true;
      });
      if (done) consentExpired += 1;
    }
    return { paymentFailed, consentExpired };
  }

  // ── for other features ──

  /** Nudges: vet-requested tests waiting for the farmer's approval. */
  async consentRequests(farmId: string) {
    const rows = await this.repo.consentPending(farmId);
    const items = await this.repo.items(rows.map((r) => r.id));
    return rows.map((b) => ({
      bookingId: b.id,
      bookingNo: b.bookingNo,
      tests: items.filter((i) => i.bookingId === b.id).map((i) => i.testName),
      consentExpiresAt: b.consentExpiresAt?.toISOString() ?? null,
      createdAt: b.createdAt,
    }));
  }

  // ── shared (also used by LabsOperations) ──

  /** Terminal / rejected state: conditional move + the pickup place back (once) + refund when paid. */
  async endInTx(
    tx: Tx,
    b: BookingRow,
    to: LabBookingStatus,
    reason: string,
    actorUserId: string | null,
    by: 'FARMER' | 'STAFF' | 'SYSTEM' = actorUserId === null ? 'SYSTEM' : 'STAFF',
  ): Promise<void> {
    const moved = await this.repo.move(tx, b.id, b.status, to, {
      statusReason: reason.slice(0, 300),
      ...(to === 'PAYMENT_FAILED' ? { failedAt: new Date() } : {}),
    });
    if (moved === null)
      throw conflict('INVALID_TRANSITION', `A ${b.status} booking cannot become ${to}`);
    if (SLOT_RELEASING.includes(to)) await this.repo.releaseSlot(tx, b.id, b.pickupSlotId);
    if (to === 'CANCELLED' && PAID.includes(b.status))
      await this.refundInTx(tx, b, b.amount.toFixed(2), reason, actorUserId);
    await this.repo.addEvent(tx, { bookingId: b.id, type: to, actorUserId, data: { reason } });
    await this.emitStatus(tx, b, to, by, b.status, /^[A-Z_]{3,40}$/.test(reason) ? reason : null);
  }

  /** vet.lab_booking_status_changed.v1 (commits with the change; notification-service tells the farmer). */
  emitStatus(
    tx: Tx,
    b: BookingRow,
    to: LabBookingStatus,
    by: 'FARMER' | 'STAFF' | 'SYSTEM',
    from: LabBookingStatus | null = b.status,
    reasonCode: string | null = null,
  ): Promise<void> {
    return emitVetEvent(
      tx,
      VET_EVENTS.labBookingStatusChanged,
      {
        bookingId: b.id,
        bookingNo: b.bookingNo,
        farmId: b.farmId,
        farmerUserId: b.farmerUserId,
        vetId: b.vetId,
        from,
        to,
        reasonCode,
        by,
      },
      `lab:${b.id}`,
    );
  }

  /** Refund decision, once per booking (payment-service executes; sourceRef dedups). */
  async refundInTx(
    tx: Tx,
    b: BookingRow,
    amount: string,
    reason: string,
    actorUserId: string | null,
  ): Promise<boolean> {
    if (b.paymentId === null) {
      this.deps.logger.error({ bookingId: b.id, reason }, 'lab refund without a payment id');
      return false;
    }
    if (!(await this.repo.markRefundRequested(tx, b.id, amount))) return false;
    await this.repo.addEvent(tx, {
      bookingId: b.id,
      type: 'REFUND_REQUESTED',
      actorUserId,
      data: { amount, reason },
    });
    await this.refundEvent(
      tx,
      {
        sourceRef: `lab:${b.id}:refund`,
        paymentId: b.paymentId,
        id: b.id,
        paise: paise(amount),
        reason: `${reason} ${b.bookingNo}`,
        requestedBy: actorUserId,
      },
      `lab:${b.id}`,
    );
    return true;
  }

  /** Realtime `lab.updated` to the farm owner (after commit; best effort). */
  push(b: { id: string; farmerUserId: string; bookingNo: string }, status: LabBookingStatus): void {
    this.deps.realtimeService.publishNow({
      room: rooms.user(b.farmerUserId),
      event: 'lab.updated',
      data: { bookingId: b.id, bookingNo: b.bookingNo, status },
    });
  }

  /** Booking detail shape (farmer + admin). */
  async view(b: BookingRow) {
    const [items, results, slots, vets] = await Promise.all([
      this.repo.items([b.id]),
      this.repo.results([b.id]),
      this.slotsOf([b]),
      b.vetId === null
        ? Promise.resolve(new Map<string, { name: string }>())
        : this.deps.vetsService.briefs([b.vetId]),
    ]);
    const tests = await this.repo.testsByIds(items.map((i) => i.testId));
    const slot = slots.get(b.pickupSlotId);
    const first = tests.find((t) => t.id === items[0]?.testId);
    const steps = (first?.timelineSteps as typeof DEFAULT_STEPS | null) ?? DEFAULT_STEPS;
    return {
      bookingId: b.id,
      bookingNo: b.bookingNo,
      status: b.status,
      displayStatus: displayStatusOf(b.status),
      statusReason: b.statusReason,
      accessionNo: b.accessionNo,
      testName: items.map((i) => i.testName).join(', '),
      labName: b.labName,
      shedName: b.shedName,
      flockType: b.birdType,
      orderedBy:
        b.requestedBy === 'VET'
          ? { type: 'VET' as const, name: vets.get(b.vetId ?? '')?.name ?? null }
          : { type: 'FARMER' as const, name: null },
      note: b.note,
      amount: b.amount.toFixed(2),
      pickup:
        slot === undefined
          ? null
          : {
              startsAt: slot.startsAt.toISOString(),
              endsAt: slot.endsAt.toISOString(),
              instructions: tests.map((t) => t.pickupInstructions).filter((x) => x !== null),
            },
      kitDispatched: b.kitDispatchedAt !== null,
      consentExpiresAt: b.consentExpiresAt?.toISOString() ?? null,
      paymentExpiresAt:
        b.status === 'PENDING_PAYMENT' ? (b.paymentExpiresAt?.toISOString() ?? null) : null,
      timeline: timelineOf(steps, {
        status: b.status,
        at: {
          PICKUP_SCHEDULED: b.scheduledAt,
          SAMPLE_COLLECTED: b.collectedAt,
          AT_LAB: b.atLabAt,
          TESTING: b.testingAt,
          RESULT_READY: b.resultReadyAt,
        },
        pickupStartsAt: slot?.startsAt ?? b.createdAt,
        tatDays: Math.max(0, ...items.map((i) => i.tatDays)),
      }),
      tests: items.map((i) => {
        const r = results.find((x) => x.itemId === i.id && x.status === 'RELEASED');
        return {
          itemId: i.id,
          testName: i.testName,
          category: i.categoryName,
          sampleType: i.sampleType,
          price: i.price.toFixed(2),
          resultTemplate: i.resultTemplate,
          result:
            r === undefined
              ? null
              : {
                  line: resultLine(i.resultTemplate, r.data),
                  data: r.data,
                  remarks: r.remarks,
                  releasedAt: r.releasedAt?.toISOString() ?? null,
                },
        };
      }),
      reportReady: b.status === 'RESULT_READY' || b.status === 'COMPLETED',
      /** Future (FMS). */
      surveillance: null,
    };
  }

  // ── private ──

  private async checkTests(testIds: readonly string[], slotId: string, farmId: string) {
    const [tests, slot, farm, s] = await Promise.all([
      this.repo.testsByIds(testIds),
      this.repo.slotById(slotId),
      this.deps.farmClient.view(farmId),
      this.deps.settingsService.snapshot(),
    ]);
    if (tests.length !== testIds.length || tests.some((t) => !t.active))
      throw invalid('body.testIds', 'unknown or inactive test');
    const labIds = new Set(tests.map((t) => t.labId));
    if (labIds.size !== 1)
      throw invalid('body.testIds', 'all tests of one booking must be done by the same lab');
    if (!slot?.active) throw invalid('body.pickupSlotId', 'unknown pickup slot');
    if (!labIds.has(slot.labId)) throw invalid('body.pickupSlotId', 'is a slot of another lab');
    if (slot.startsAt.getTime() < Date.now() + s.labMinLeadHours * 3_600_000)
      throw invalid('body.pickupSlotId', 'is too soon or in the past');
    const territory = farm?.location?.territoryCode ?? null;
    if (slot.territoryCode !== null && slot.territoryCode !== territory)
      throw invalid('body.pickupSlotId', 'does not serve this farm');
    const [lab, cats] = await Promise.all([
      this.repo.labById(slot.labId),
      this.repo.categoriesByIds(tests.map((t) => t.categoryId)),
    ]);
    if (!lab?.active) throw invalid('body.pickupSlotId', 'the lab is not taking bookings');
    return { tests, slot, lab, categories: new Map(cats.map((c) => [c.id, c.name])) };
  }

  private async withPayment(userId: string, bookingId: string) {
    const b = await this.repo.byId(bookingId);
    if (b === null) throw new NotFoundError('Lab booking');
    if (b.status !== 'PENDING_PAYMENT') return { booking: await this.view(b), payment: null };
    const payment = await this.deps.paymentClient.createVetPayment({
      referenceType: 'LAB_BOOKING',
      referenceId: b.id,
      userId,
      amountPaise: paise(b.amount.toFixed(2)),
      expiresAt: b.paymentExpiresAt ?? new Date(Date.now() + 10 * 60_000),
    });
    await this.repo.setPaymentId(undefined, b.id, payment.paymentId);
    return { booking: await this.view(b), payment };
  }

  private async owned(farmer: Farmer, id: string, mode: 'read' | 'write'): Promise<BookingRow> {
    const b = await this.repo.byId(id);
    if (b === null) throw new NotFoundError('Lab booking');
    try {
      await this.deps.farmAccess.require(farmer.userId, b.farmId, mode);
    } catch (err) {
      if (err instanceof NotFoundError) throw new NotFoundError('Lab booking');
      throw err;
    }
    return b;
  }

  private async slotsOf(rows: readonly BookingRow[]) {
    const ids = [...new Set(rows.map((r) => r.pickupSlotId))];
    const slots = await Promise.all(ids.map((id) => this.repo.slotById(id)));
    return new Map(slots.filter((s) => s !== null).map((s) => [s.id, s]));
  }

  private lineOf(items: readonly ItemRow[], released: readonly ResultRow[]): string {
    return released
      .map((r) => {
        const i = items.find((x) => x.id === r.itemId);
        return i === undefined ? '' : resultLine(i.resultTemplate, r.data);
      })
      .filter((x) => x !== '')
      .join(' · ');
  }

  private pdfRows(template: LabResultTemplate, data: unknown): [string, unknown][] {
    const d = data as Record<string, unknown>;
    if (template === 'TITRE_DISTRIBUTION')
      return [
        ['Birds', d.birds],
        ['Mean (log₂)', d.mean],
        ['SD', d.sd],
        ['CV %', d.cvPct],
        ['Target', d.target],
        ['Interpretation', d.interpretation],
      ];
    if (template === 'LIMIT_PASS_FAIL')
      return [
        ['Value', `${String(d.value)} ${String(d.unit)}`],
        ['Limit', d.limit],
        ['Passed', d.passed === true ? 'Yes' : 'No'],
      ];
    if (template === 'AST_TABLE')
      return ((d.rows ?? []) as { antibiotic: string; result: string; mic?: string }[]).map((r) => [
        r.antibiotic,
        `${r.result}${r.mic === undefined ? '' : ` (MIC ${r.mic})`}`,
      ]);
    return [];
  }

  private refundEvent(
    tx: Tx,
    r: {
      sourceRef: string;
      paymentId: string;
      id: string;
      paise: number;
      reason: string;
      requestedBy?: string | null;
    },
    correlationId: string,
  ) {
    return emitVetEvent(
      tx,
      VET_EVENTS.refundRequested,
      {
        sourceRef: r.sourceRef,
        paymentId: r.paymentId,
        referenceType: 'LAB_BOOKING',
        referenceId: r.id,
        amountPaise: r.paise,
        reason: r.reason,
        requestedBy: r.requestedBy ?? null,
      },
      correlationId,
    );
  }
}
