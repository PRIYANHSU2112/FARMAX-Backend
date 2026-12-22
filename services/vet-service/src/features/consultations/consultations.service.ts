import { type StatsRange, istRange, sumCounts, toCounts } from '@farmx/common/stats';
import { ForbiddenError, NotFoundError } from '@farmx/common/errors';
import type { RunInTransaction, Tx } from '@farmx/database';

import type { FarmAccess, FarmRef } from '../../adapters/farm-access.js';
import type { MediaClient } from '../../adapters/media-client.js';
import { type ConsultMode, modeViews, requireBookableMode } from '../../adapters/modes.js';
import type { OrderClient } from '../../adapters/order-client.js';
import type { PaymentCheckout, PaymentClient } from '../../adapters/payment-client.js';
import type { PoolVersion } from '../../adapters/pool.js';
import type { VetConfig } from '../../config/index.js';
import { type Farmer, type Staff, staffActor } from '../../middleware/guards.js';
import { conflict, invalid, toDate } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import { type AvailabilityService, istDateOf } from '../availability/index.js';
import type { CallsService } from '../calls/index.js';
import type { ClinicalService, FollowUpInput } from '../clinical/index.js';
import type { DirectoryService } from '../directory/index.js';
import type { FlocksService } from '../flocks/index.js';
import type { IdempotencyService } from '../idempotency/index.js';
import type { PrescriptionsService } from '../prescriptions/index.js';
import type { RepeatsService } from '../repeats/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetBrief, VetsService } from '../vets/index.js';
import type { ConsultActor, ConsultationsLifecycle } from './consultations.lifecycle.js';
import type { ConsultationRow, ConsultationsRepository } from './consultations.repository.js';
import {
  docNo,
  farmerCancelRefund,
  istTimeOf,
  istYear,
  paiseOf,
  waitMinutesOf,
} from './consultations.rules.js';
import {
  type AdminListQuery,
  type ConsultationStatus,
  type ConsultContext,
  type DoctorListQuery,
  type HoldInput,
  type InstantInput,
  type MyListQuery,
  OPEN_STATUSES,
  PAID_OPEN,
  PROTECTED_BOOKINGS,
  type PrepareInput,
} from './consultations.types.js';

const ANY_VET_CANDIDATES = 5;
export const START_EARLY_MINUTES = 10;
const UPCOMING: readonly ConsultationStatus[] = OPEN_STATUSES.filter((s) => s !== 'HOLD');
const PAST: readonly ConsultationStatus[] = [
  'COMPLETED',
  'PAYMENT_FAILED',
  'TIMED_OUT',
  'CANCELLED_BY_FARMER',
  'CANCELLED_BY_VET',
  'NO_SHOW_FARMER',
  'NO_SHOW_VET',
];
const RECENT: readonly ConsultationStatus[] = [
  'BOOKED',
  'WAITING',
  'ASSIGNED',
  'IN_PROGRESS',
  'COMPLETED',
];
const FARMER_CANCELLABLE: readonly ConsultationStatus[] = [
  'HOLD',
  'PENDING_PAYMENT',
  'BOOKED',
  'WAITING',
  'ASSIGNED',
];
const MODE_SWITCHABLE: readonly ConsultationStatus[] = [
  'HOLD',
  'PENDING_PAYMENT',
  'BOOKED',
  'WAITING',
  'ASSIGNED',
  'IN_PROGRESS',
];
const PREPARABLE: readonly ConsultationStatus[] = ['HOLD', 'PENDING_PAYMENT', 'BOOKED', 'WAITING'];
const ADMIN_CANCELLABLE: readonly ConsultationStatus[] = [
  'PENDING_PAYMENT',
  'BOOKED',
  'WAITING',
  'ASSIGNED',
];

const minutes = (n: number) => n * 60_000;
const money = (d: { toFixed(n: number): string }) => d.toFixed(2);
const KIND_OF = { image: 'IMAGE', video: 'VIDEO', document: 'PDF' } as const;

const farmerOf = (farmer: Farmer): ConsultActor => ({ type: 'FARMER', id: farmer.userId });
const vetActor = (staff: Staff): ConsultActor => ({ type: 'VET', id: staff.userId });
const staffOfActor = (staff: Staff): ConsultActor => ({ type: 'STAFF', id: staff.userId });

const slotView = (c: { slotStart: Date | null; slotEnd: Date | null }) =>
  c.slotStart === null || c.slotEnd === null
    ? null
    : {
        start: c.slotStart.toISOString(),
        end: c.slotEnd.toISOString(),
        date: istDateOf(c.slotStart),
        time: istTimeOf(c.slotStart),
      };

const vetView = (v: VetBrief | undefined, vetId: string | null) =>
  vetId === null
    ? null
    : {
        vetId,
        name: v?.name ?? null,
        photoUrl: v?.photoUrl ?? null,
        degrees: v?.degrees ?? [],
        title: v?.title ?? null,
      };

interface FlockSnapshot {
  shedName: string;
  birdType: string;
  currentCount: number;
  ageDays: number;
}

const flockView = (c: ConsultationRow) =>
  c.flockId === null
    ? null
    : {
        flockId: c.flockId,
        shedId: c.shedId,
        ...((c.flockSnapshot ?? {}) as Partial<FlockSnapshot>),
      };

/** One consultation in a list (My consultations, doctor day list, admin). */
const cardOf = (c: ConsultationRow, vets: Map<string, VetBrief>) => ({
  consultationId: c.id,
  consultNo: c.consultNo,
  status: c.status,
  bookingType: c.bookingType,
  mode: c.mode,
  vet: vetView(c.vetId === null ? undefined : vets.get(c.vetId), c.vetId),
  slot: slotView(c),
  shedName: (c.flockSnapshot as Partial<FlockSnapshot> | null)?.shedName ?? null,
  fee: money(c.fee),
  createdAt: c.createdAt.toISOString(),
});

/**
 * Consultations (D-63 phase 3; Figma C-21b / C-21c / C-21d): holds (savepoint + EXCLUDE, "Any
 * vet" candidates), prepare, confirm → payment intent, instant queue, cancel / reschedule / mode,
 * the doctor queue and session, admin reassign / cancel, and what other features need (busy
 * time, the BOOKINGS_AFFECTED guard). Status changes go through ConsultationsLifecycle.
 */
export class ConsultationsService {
  constructor(
    private readonly deps: {
      consultationsRepository: ConsultationsRepository;
      consultationsLifecycle: ConsultationsLifecycle;
      runInTransaction: RunInTransaction;
      idempotencyService: IdempotencyService;
      auditService: AuditService;
      availabilityService: AvailabilityService;
      farmAccess: FarmAccess;
      flocksService: FlocksService;
      directoryService: DirectoryService;
      vetsService: VetsService;
      settingsService: SettingsService;
      paymentClient: PaymentClient;
      orderClient: OrderClient;
      mediaClient: MediaClient;
      callsService: CallsService;
      prescriptionsService: PrescriptionsService;
      repeatsService: RepeatsService;
      clinicalService: ClinicalService;
      poolVersion: PoolVersion;
      config: Readonly<VetConfig>;
    },
  ) {}

  private get repo() {
    return this.deps.consultationsRepository;
  }

  private get life() {
    return this.deps.consultationsLifecycle;
  }

  // ── farmer: book (C-21b step 1) ──

  /**
   * POST /consultations/holds (Idempotency-Key). A specific vet's offered slot, or "Any vet": the
   * best 5 that offer it, each tried in its own savepoint under FOR KEY SHARE (23P01 → next;
   * 23505 = the farmer already holds → stop). The farmer's previous hold expires first.
   */
  async hold(farmer: Farmer, key: string, input: HoldInput) {
    requireBookableMode(this.deps.config, input.mode);
    const farm = await this.deps.farmAccess.require(farmer.userId, input.farmId, 'write');
    const slotStart = new Date(input.slotStart);
    const [flock, context] = await Promise.all([
      input.flockId === undefined
        ? null
        : this.deps.flocksService.snapshotFor(farm.farmId, input.flockId),
      this.checkContext(farm, input.context),
    ]);
    const { candidates } =
      input.vetId === null
        ? await this.deps.directoryService.candidates(
            farm,
            {
              slotStart,
              mode: input.mode,
              ...(input.language === undefined ? {} : { language: input.language }),
              ...(input.speciality === undefined ? {} : { speciality: input.speciality }),
            },
            ANY_VET_CANDIDATES,
          )
        : await this.deps.directoryService
            .slotOffer(input.vetId, slotStart, input.mode)
            .then((o) => ({ candidates: [{ vet: o.vet, slot: o.slot }], settings: o.settings }));
    const firstVet = input.vetId ?? candidates[0]?.vet.id ?? null;
    if (candidates.length === 0) throw await this.slotTaken(firstVet, slotStart, input.mode);
    const s = await this.deps.settingsService.snapshot();
    try {
      const res = await this.deps.idempotencyService.run(
        { userId: farmer.userId, routeId: 'consultations.hold', key, request: input },
        201,
        async (tx) => {
          await this.repo.expireFarmerHolds(tx, farmer.userId);
          const n = await this.repo.nextNumber(tx, 'VC', istYear());
          const now = new Date();
          for (const [i, cand] of candidates.entries()) {
            const slotEnd = new Date(cand.slot.end);
            const r = await this.repo.inSavepoint(tx, `sp_hold_${String(i)}`, async () => {
              const vet = await this.deps.vetsService.lockKeyShare(tx, cand.vet.id);
              if (vet.status !== 'ACTIVE' || vet.held) return null;
              // Re-checked under the lock: an availability edit that just committed wins (#38).
              if (
                !(await this.deps.availabilityService.offersInTx(tx, vet, {
                  start: slotStart,
                  end: slotEnd,
                  mode: input.mode,
                }))
              )
                return null;
              return this.repo.create(tx, {
                consultNo: docNo('VC', istYear(), n),
                farmerUserId: farmer.userId,
                farmId: farm.farmId,
                shedId: flock?.shedId ?? null,
                flockId: flock?.flockId ?? null,
                ...(flock === null ? {} : { flockSnapshot: flock.snapshot }),
                vetId: cand.vet.id,
                bookingType: 'SCHEDULED',
                mode: input.mode,
                slotStart,
                slotEnd,
                blockedUntil: new Date(slotEnd.getTime() + minutes(s.bufferMinutes)),
                status: 'HOLD',
                fee: cand.vet.fee,
                feeQuoteVersion: cand.vet.version,
                holdExpiresAt: new Date(now.getTime() + minutes(s.holdTtlMinutes)),
                ...(context === null ? {} : { context: context as object }),
                whatsappReminder: input.whatsappReminder,
              });
            });
            if (r.ok && r.value !== null) {
              await this.repo.addEvent(tx, {
                consultationId: r.value.id,
                type: 'CREATED',
                toStatus: 'HOLD',
                actorType: 'FARMER',
                actorId: farmer.userId,
                data: { anyVet: input.vetId === null, attempt: i + 1 },
              });
              return this.holdView(r.value, cand.vet);
            }
            if (!r.ok && r.violation.kind === 'UNIQUE')
              throw conflict(
                'HOLD_IN_PROGRESS',
                'Another booking of yours is being held right now; try again',
              );
          }
          throw conflict('SLOT_TAKEN', 'That slot was just taken', {});
        },
      );
      return res;
    } catch (err) {
      if (isReason(err, 'SLOT_TAKEN')) throw await this.slotTaken(firstVet, slotStart, input.mode);
      throw err;
    }
  }

  /** PUT /consultations/{id}/prepare (C-21c "Help the vet prepare"). */
  async prepare(farmer: Farmer, id: string, input: PrepareInput) {
    const c = await this.owned(farmer, id, 'write');
    if (!PREPARABLE.includes(c.status))
      throw conflict('NOT_PREPARABLE', `A ${c.status} consultation cannot be changed`);
    const files =
      input.attachments?.map((receipt, i) => {
        const f = this.deps.mediaClient.verify(
          receipt,
          farmer.userId,
          `body.attachments.${String(i)}`,
          'vet_clinical',
        );
        return {
          kind: KIND_OF[f.kind],
          mediaKey: f.key,
          mime: f.mime,
          sizeBytes: f.size,
          fileName: f.fileName,
        };
      }) ?? null;
    await this.deps.runInTransaction(async (tx) => {
      const row = await this.lockedOwned(tx, c);
      if (!PREPARABLE.includes(row.status))
        throw conflict('NOT_PREPARABLE', `A ${row.status} consultation cannot be changed`);
      await this.repo.patch(tx, id, row.status, {
        ...(input.observation === undefined ? {} : { observation: input.observation }),
      });
      if (files !== null) await this.repo.replaceAttachments(tx, id, farmer.userId, files);
      const consents = await this.repo.consents(id, tx);
      if (consents.get('PURCHASES_AND_RX') !== input.sharePurchasesAndRx)
        await this.repo.addConsent(tx, {
          consultationId: id,
          type: 'PURCHASES_AND_RX',
          granted: input.sharePurchasesAndRx,
          actorUserId: farmer.userId,
        });
      await this.repo.addEvent(tx, {
        consultationId: id,
        type: 'PREPARED',
        actorType: 'FARMER',
        actorId: farmer.userId,
        data: { attachments: files?.length ?? null, share: input.sharePurchasesAndRx },
      });
    });
    return this.get(farmer, id);
  }

  /**
   * POST /consultations/{id}/confirm ("Book video consult · 11:30"): HOLD → PENDING_PAYMENT, then
   * the payment intent (idempotent per consultation in payment-service). A repeat confirm while
   * PENDING_PAYMENT returns the same intent.
   */
  async confirm(farmer: Farmer, id: string, feeQuoteVersion: number) {
    const c = await this.owned(farmer, id, 'write');
    requireBookableMode(this.deps.config, c.mode);
    if (c.feeQuoteVersion !== feeQuoteVersion)
      throw conflict('FEE_QUOTE_CHANGED', 'The fee changed; review the booking again', {
        fee: money(c.fee),
        feeQuoteVersion: c.feeQuoteVersion,
      });
    let row = c;
    if (c.status === 'HOLD') {
      const s = await this.deps.settingsService.snapshot();
      row = await this.deps.runInTransaction(async (tx) => {
        const cur = await this.lockedOwned(tx, c);
        if (cur.status === 'PENDING_PAYMENT') return cur;
        if (cur.status !== 'HOLD' || (cur.holdExpiresAt ?? new Date(0)) <= new Date())
          throw conflict('HOLD_EXPIRED', 'The slot hold expired; pick the slot again');
        const moved = await this.life.move(tx, cur, 'PENDING_PAYMENT', farmerOf(farmer), {
          data: { paymentExpiresAt: new Date(Date.now() + minutes(s.paymentWindowMinutes)) },
        });
        if (moved === null) throw conflict('HOLD_EXPIRED', 'The slot hold expired');
        return moved;
      });
    } else if (c.status !== 'PENDING_PAYMENT')
      throw conflict('NOT_PAYABLE', `A ${c.status} consultation cannot be paid`);
    const payment = await this.intentFor(row);
    return { consultation: await this.get(farmer, id), payment };
  }

  /**
   * POST /consultations/instant (C-21d "Video now" / C-21a "Consult now", Idempotency-Key): one
   * open request per farmer (partial unique → 409 INSTANT_ALREADY_OPEN); paid → WAITING.
   */
  async instant(farmer: Farmer, key: string, input: InstantInput) {
    requireBookableMode(this.deps.config, input.mode);
    const farm = await this.deps.farmAccess.require(farmer.userId, input.farmId, 'write');
    const [flock, context, s] = await Promise.all([
      input.flockId === undefined
        ? null
        : this.deps.flocksService.snapshotFor(farm.farmId, input.flockId),
      this.checkContext(farm, input.context),
      this.deps.settingsService.snapshot(),
    ]);
    const res = await this.deps.idempotencyService.run(
      { userId: farmer.userId, routeId: 'consultations.instant', key, request: input },
      201,
      async (tx) => {
        const n = await this.repo.nextNumber(tx, 'VC', istYear());
        const r = await this.repo.inSavepoint(tx, 'sp_instant', () =>
          this.repo.create(tx, {
            consultNo: docNo('VC', istYear(), n),
            farmerUserId: farmer.userId,
            farmId: farm.farmId,
            shedId: flock?.shedId ?? null,
            flockId: flock?.flockId ?? null,
            ...(flock === null ? {} : { flockSnapshot: flock.snapshot }),
            bookingType: 'INSTANT',
            mode: input.mode,
            status: 'PENDING_PAYMENT',
            fee: s.instantFee,
            feeQuoteVersion: 1,
            paymentExpiresAt: new Date(Date.now() + minutes(s.paymentWindowMinutes)),
            observation: input.question ?? null,
            ...(context === null ? {} : { context: context as object }),
            whatsappReminder: input.whatsappReminder,
          }),
        );
        if (!r.ok)
          throw conflict(
            'INSTANT_ALREADY_OPEN',
            'You already have an instant consultation open; finish or cancel it first',
          );
        await this.repo.addEvent(tx, {
          consultationId: r.value.id,
          type: 'CREATED',
          toStatus: 'PENDING_PAYMENT',
          actorType: 'FARMER',
          actorId: farmer.userId,
        });
        await this.repo.addConsent(tx, {
          consultationId: r.value.id,
          type: 'RX_HISTORY',
          granted: input.shareRxHistory,
          actorUserId: farmer.userId,
        });
        return { consultationId: r.value.id };
      },
    );
    const row = await this.repo.byId(res.body.consultationId);
    if (row === null) throw new NotFoundError('Consultation');
    const payment = row.status === 'PENDING_PAYMENT' ? await this.intentFor(row) : null;
    return {
      status: res.status,
      replayed: res.replayed,
      body: { consultation: await this.get(farmer, row.id), payment },
    };
  }

  // ── farmer: read ──

  /** GET /consultations/{id} (status, slot, vet, call state, queue position, refund). */
  async get(farmer: Farmer, id: string) {
    return this.detail(await this.owned(farmer, id, 'read'));
  }

  /** GET /me/consultations (UPCOMING / PAST / ALL; keyset, newest first). */
  async listMine(farmer: Farmer, q: MyListQuery) {
    if (q.farmId !== undefined) await this.deps.farmAccess.require(farmer.userId, q.farmId);
    const rows = await this.repo.listForFarmer({
      farmerUserId: farmer.userId,
      ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
      ...(q.scope === 'UPCOMING' ? { statuses: UPCOMING } : {}),
      ...(q.scope === 'PAST' ? { statuses: PAST } : {}),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      take: q.limit + 1,
    });
    return this.page(rows, q.limit);
  }

  // ── farmer: change ──

  /**
   * POST /consultations/{id}/cancel. HOLD / PENDING_PAYMENT: nothing was paid (an open intent is
   * voided). WAITING / ASSIGNED: full refund. BOOKED: full refund only inside the window.
   */
  async cancel(farmer: Farmer, id: string, reason: string | undefined) {
    const c = await this.owned(farmer, id, 'write');
    const s = await this.deps.settingsService.snapshot();
    const out = await this.deps.runInTransaction(async (tx) => {
      const row = await this.lockedOwned(tx, c);
      if (!FARMER_CANCELLABLE.includes(row.status))
        throw conflict('NOT_CANCELLABLE', `A ${row.status} consultation cannot be cancelled`);
      const moved = await this.life.move(tx, row, 'CANCELLED_BY_FARMER', farmerOf(farmer), {
        data: { cancelledBy: farmer.userId },
        reason: reason ?? 'Cancelled by the farmer',
      });
      if (moved === null) throw conflict('CHANGED', 'The consultation changed; reload');
      const refund = PAID_OPEN.includes(row.status)
        ? farmerCancelRefund({
            status: row.status,
            slotStart: row.slotStart,
            now: new Date(),
            fullRefundMinutes: s.cancelFullRefundMinutes,
            fee: money(row.fee),
          })
        : null;
      if (refund !== null)
        await this.life.requestRefund(tx, moved, refund, 'FARMER_CANCEL', farmerOf(farmer));
      return { voidPayment: row.status === 'PENDING_PAYMENT' ? row.paymentId : null };
    });
    if (out.voidPayment !== null)
      await this.life.voidPayment(out.voidPayment, 'Consultation cancelled by the farmer');
    return this.get(farmer, id);
  }

  /** POST /consultations/{id}/reschedule: BOOKED, same vet, inside the free-cancel window. */
  async reschedule(farmer: Farmer, id: string, slotStartIso: string) {
    const c = await this.owned(farmer, id, 'write');
    if (c.status !== 'BOOKED' || c.vetId === null || c.slotStart === null)
      throw conflict('NOT_RESCHEDULABLE', `A ${c.status} consultation cannot be rescheduled`);
    const s = await this.deps.settingsService.snapshot();
    if (c.slotStart.getTime() - Date.now() < minutes(s.cancelFullRefundMinutes))
      throw conflict(
        'RESCHEDULE_WINDOW_CLOSED',
        `Reschedule at least ${String(s.cancelFullRefundMinutes)} minutes before the slot`,
      );
    const slotStart = new Date(slotStartIso);
    const vetId = c.vetId;
    const offer = await this.deps.directoryService.slotOffer(vetId, slotStart, c.mode);
    const slotEnd = new Date(offer.slot.end);
    const ok = await this.deps.runInTransaction(async (tx) => {
      const row = await this.lockedOwned(tx, c);
      if (row.status !== 'BOOKED')
        throw conflict('NOT_RESCHEDULABLE', `A ${row.status} consultation cannot be rescheduled`);
      const r = await this.repo.inSavepoint(tx, 'sp_reschedule', async () => {
        const vet = await this.deps.vetsService.lockKeyShare(tx, vetId);
        if (
          vet.status !== 'ACTIVE' ||
          vet.held ||
          !(await this.deps.availabilityService.offersInTx(tx, vet, {
            start: slotStart,
            end: slotEnd,
            mode: row.mode,
          }))
        )
          throw conflict('SLOT_UNAVAILABLE', 'This vet does not offer that time any more');
        return this.repo.patch(tx, id, 'BOOKED', {
          prevSlotStart: row.slotStart,
          slotStart,
          slotEnd,
          blockedUntil: new Date(slotEnd.getTime() + minutes(s.bufferMinutes)),
          reminderSentAt: null,
        });
      });
      if (!r.ok) return false;
      await this.repo.addEvent(tx, {
        consultationId: id,
        type: 'RESCHEDULED',
        actorType: 'FARMER',
        actorId: farmer.userId,
        data: { from: row.slotStart?.toISOString() ?? null, to: slotStart.toISOString() },
      });
      return true;
    });
    if (!ok) throw await this.slotTaken(vetId, slotStart, c.mode);
    return this.get(farmer, id);
  }

  /** PATCH /consultations/{id}/mode (VOICE ⇄ CHAT, also during the session; VIDEO → 422). */
  async changeMode(farmer: Farmer, id: string, mode: ConsultMode) {
    requireBookableMode(this.deps.config, mode);
    const c = await this.owned(farmer, id, 'write');
    if (c.mode === mode) return this.detail(c);
    await this.deps.runInTransaction(async (tx) => {
      const row = await this.lockedOwned(tx, c);
      if (!MODE_SWITCHABLE.includes(row.status))
        throw conflict('MODE_LOCKED', `A ${row.status} consultation cannot change mode`);
      if (row.vetId !== null) {
        const vet = await this.deps.vetsService.lockKeyShare(tx, row.vetId);
        if (!vet.modes.includes(mode))
          throw conflict('MODE_NOT_OFFERED', `This vet does not offer ${mode} consults`);
      }
      await this.repo.patch(tx, id, row.status, { mode });
      await this.repo.addEvent(tx, {
        consultationId: id,
        type: 'MODE_CHANGED',
        actorType: 'FARMER',
        actorId: farmer.userId,
        data: { from: row.mode, to: mode },
      });
    });
    return this.get(farmer, id);
  }

  /**
   * GET /orders/{orderId}/vet-context (C-21d "Ask a vet about this order"): the order must belong
   * to the guarded farm (else 404, #44 / #51). Product image / manufacturer / consignment and the
   * Gold benefit have no source yet → null.
   */
  async vetContext(
    farmer: Farmer,
    orderId: string,
    q: { farmId: string; variantId?: string; batchNo?: string },
  ) {
    const farm = await this.deps.farmAccess.require(farmer.userId, q.farmId);
    const order = await this.deps.orderClient.view(orderId);
    if (order?.farmId !== farm.farmId) throw new NotFoundError('Order');
    const line =
      q.variantId === undefined
        ? order.lines[0]
        : order.lines.find((l) => l.variantId === q.variantId);
    if (q.variantId !== undefined && line === undefined)
      throw invalid('query.variantId', 'is not a line of this order');
    const [flocks, s, waiting] = await Promise.all([
      this.deps.flocksService.activeOfFarm(farm.farmId),
      this.deps.settingsService.snapshot(),
      this.repo.countWaiting(),
    ]);
    return {
      order: { orderId: order.id, orderNo: order.orderNo, consignmentNo: null },
      product:
        line === undefined
          ? null
          : {
              variantId: line.variantId,
              name: line.name,
              sku: line.sku,
              imageUrl: null,
              batchNo: q.batchNo ?? null,
              manufacturer: null,
            },
      flocks,
      waitMinutes: waitMinutesOf(waiting, null, s),
      fee: s.instantFee,
      modes: modeViews(this.deps.config),
      /** Future: Gold membership consultation benefit. */
      goldBenefit: null,
    };
  }

  // ── doctor ──

  /** GET /vet/doctor/queue: instant requests waiting for a vet (oldest first). */
  async queue(staff: Staff) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const rows = await this.repo.queue(50);
    const now = Date.now();
    return rows
      .filter((c) => vet.modes.includes(c.mode))
      .map((c) => ({
        consultationId: c.id,
        consultNo: c.consultNo,
        mode: c.mode,
        waitingSince: c.firstQueuedAt?.toISOString() ?? null,
        waitedMinutes:
          c.firstQueuedAt === null ? 0 : Math.floor((now - c.firstQueuedAt.getTime()) / 60_000),
        flock: flockView(c),
        question: c.observation,
        hasOrderContext: (c.context as ConsultContext | null)?.orderId !== undefined,
        assignAttempts: c.assignAttempts,
      }));
  }

  /**
   * POST /vet/doctor/queue/{id}/accept: one conditional move WAITING → ASSIGNED that sets the slot
   * (now … now + instantSlotMinutes) in a savepoint under FOR KEY SHARE. 23P01 → VET_SLOT_CONFLICT
   * (an upcoming booking), 23505 → VET_BUSY (one live consult per vet); a lost race → ALREADY_TAKEN.
   */
  async accept(staff: Staff, id: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    if (vet.status !== 'ACTIVE') throw conflict('VET_NOT_ACTIVE', 'Your profile is not active');
    const s = await this.deps.settingsService.snapshot();
    await this.deps.runInTransaction(async (tx) => {
      const c = await this.repo.lockById(tx, id);
      if (c === null) throw new NotFoundError('Consultation');
      if (c.status !== 'WAITING' || c.vetId !== null)
        throw conflict('ALREADY_TAKEN', 'Another vet took this request');
      if (!vet.modes.includes(c.mode))
        throw conflict('MODE_NOT_OFFERED', `You do not offer ${c.mode} consults`);
      const now = new Date();
      const slotEnd = new Date(now.getTime() + minutes(s.instantSlotMinutes));
      const r = await this.repo.inSavepoint(tx, 'sp_accept', async () => {
        const v = await this.deps.vetsService.lockKeyShare(tx, vet.id);
        if (v.status !== 'ACTIVE') throw conflict('VET_NOT_ACTIVE', 'Your profile is not active');
        return this.life.move(tx, c, 'ASSIGNED', vetActor(staff), {
          data: {
            vetId: vet.id,
            slotStart: now,
            slotEnd,
            blockedUntil: new Date(slotEnd.getTime() + minutes(s.bufferMinutes)),
            assignedAt: now,
          },
        });
      });
      if (!r.ok)
        throw r.violation.kind === 'EXCLUSION'
          ? conflict('VET_SLOT_CONFLICT', 'You have a booked consult in the next session window')
          : conflict('VET_BUSY', 'Finish your current consult first');
      if (r.value === null) throw conflict('ALREADY_TAKEN', 'Another vet took this request');
    });
    return this.doctorGet(staff, id);
  }

  /** GET /vet/doctor/consultations?date&status (IST day of the slot). */
  async doctorList(staff: Staff, q: DoctorListQuery) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const from =
      q.date === undefined ? undefined : new Date(toDate(q.date).getTime() - minutes(330));
    const rows = await this.repo.listForVet({
      vetId: vet.id,
      ...(from === undefined ? {} : { from, to: new Date(from.getTime() + 86_400_000) }),
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      take: q.limit + 1,
    });
    return this.page(rows, q.limit);
  }

  /** GET /vet/doctor/consultations/{id} (own consults only; the clinical workspace is phase 5). */
  async doctorGet(staff: Staff, id: string) {
    return this.detail(await this.ownConsult(staff, id));
  }

  /** POST …/{id}/start: BOOKED (from 10 min before the slot) / ASSIGNED → IN_PROGRESS. */
  async start(staff: Staff, id: string) {
    const c = await this.ownConsult(staff, id);
    if (
      c.status === 'BOOKED' &&
      c.slotStart !== null &&
      Date.now() < c.slotStart.getTime() - minutes(START_EARLY_MINUTES)
    )
      throw conflict('TOO_EARLY', `Start at most ${String(START_EARLY_MINUTES)} minutes early`);
    await this.deps.runInTransaction(async (tx) => {
      const row = await this.lockedOwn(tx, c);
      if (row.status !== 'BOOKED' && row.status !== 'ASSIGNED')
        throw conflict('INVALID_TRANSITION', `A ${row.status} consultation cannot start`);
      const r = await this.repo.inSavepoint(tx, 'sp_start', () =>
        this.life.move(tx, row, 'IN_PROGRESS', vetActor(staff), {
          data: { startedAt: new Date() },
        }),
      );
      if (!r.ok) throw conflict('VET_BUSY', 'Finish your current consult first');
      if (r.value === null) throw conflict('CHANGED', 'The consultation changed; reload');
    });
    return this.doctorGet(staff, id);
  }

  /** POST …/{id}/complete {followUps?}: IN_PROGRESS → COMPLETED (+ planned follow-ups). */
  async complete(staff: Staff, id: string, followUps: readonly FollowUpInput[] = []) {
    const c = await this.ownConsult(staff, id);
    await this.deps.runInTransaction(async (tx) => {
      const row = await this.lockedOwn(tx, c);
      if (row.status !== 'IN_PROGRESS')
        throw conflict('INVALID_TRANSITION', `A ${row.status} consultation cannot be completed`);
      const moved = await this.life.move(tx, row, 'COMPLETED', vetActor(staff), {
        data: { endedAt: new Date() },
      });
      if (moved === null) throw conflict('CHANGED', 'The consultation changed; reload');
      if (row.vetId !== null) {
        await this.deps.vetsService.bumpConsultCount(tx, row.vetId);
        if (followUps.length > 0)
          await this.deps.clinicalService.addFollowUpsInTx(
            tx,
            { id: row.id, farmId: row.farmId, vetId: row.vetId },
            followUps,
          );
      }
    });
    await this.deps.poolVersion.bump();
    return this.doctorGet(staff, id);
  }

  /** POST …/{id}/no-show: the farmer never joined (after the grace minutes) → NO_SHOW_FARMER. */
  async markFarmerNoShow(staff: Staff, id: string) {
    const c = await this.ownConsult(staff, id);
    const s = await this.deps.settingsService.snapshot();
    if (c.slotStart === null || Date.now() < c.slotStart.getTime() + minutes(s.noShowGraceMinutes))
      throw conflict(
        'TOO_EARLY',
        `Mark a no-show at least ${String(s.noShowGraceMinutes)} minutes after the start`,
      );
    await this.deps.runInTransaction(async (tx) => {
      const row = await this.lockedOwn(tx, c);
      if (row.status !== 'BOOKED' && row.status !== 'IN_PROGRESS')
        throw conflict('INVALID_TRANSITION', `A ${row.status} consultation cannot be a no-show`);
      const moved = await this.life.move(tx, row, 'NO_SHOW_FARMER', vetActor(staff), {
        data: { endedAt: new Date() },
        reason: 'The farmer did not join',
      });
      if (moved === null) throw conflict('CHANGED', 'The consultation changed; reload');
    });
    return this.doctorGet(staff, id);
  }

  // ── admin ──

  /** Consultations booked on India days `from` … `to`, of the vets the caller covers. */
  async stats(staff: Staff, range: StatsRange) {
    const rows = await this.repo.stats(
      istRange(range),
      await this.deps.vetsService.scopedVetIds(staff, 'vets.view'),
    );
    return {
      from: range.from,
      to: range.to,
      total: sumCounts(rows),
      byStatus: toCounts(rows.map((r) => ({ key: r.status, count: r.count }))),
      byMode: toCounts(rows.map((r) => ({ key: r.mode, count: r.count }))),
    };
  }

  async adminList(staff: Staff, q: AdminListQuery) {
    let vetIds = await this.deps.vetsService.scopedVetIds(staff, 'vets.view');
    if (q.vetId !== undefined) {
      if (vetIds !== undefined && !vetIds.includes(q.vetId))
        return { items: [], nextCursor: null, limit: q.limit };
      vetIds = [q.vetId];
    }
    if (vetIds?.length === 0) return { items: [], nextCursor: null, limit: q.limit };
    const rows = await this.repo.adminList({
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(vetIds === undefined ? {} : { vetIds }),
      ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
      ...(q.from === undefined ? {} : { from: toDate(q.from) }),
      ...(q.to === undefined ? {} : { to: new Date(toDate(q.to).getTime() + 86_400_000) }),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      take: q.limit + 1,
    });
    return this.page(rows, q.limit);
  }

  async adminGet(staff: Staff, id: string) {
    const c = await this.visibleToStaff(staff, id, 'vets.view');
    const [view, events] = await Promise.all([this.detail(c), this.repo.events(id)]);
    return {
      ...view,
      farmerUserId: c.farmerUserId,
      events: events.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
    };
  }

  /**
   * POST /admin/vet/consultations/{id}/reassign {vetId, reason}: same slot, another vet (savepoint
   * + FOR KEY SHARE; 23P01 → VET_SLOT_CONFLICT). Fee unchanged. Clears BOOKINGS_AFFECTED.
   */
  async reassign(staff: Staff, id: string, input: { vetId: string; reason: string }) {
    const c = await this.visibleToStaff(staff, id, 'vets.manage');
    const target = await this.deps.vetsService.visibleVet(staff, input.vetId, 'vets.manage');
    if (target.status !== 'ACTIVE') throw conflict('VET_NOT_ACTIVE', 'That vet is not active');
    if (target.accountHold !== null || target.appAccessSuspendedAt !== null)
      throw conflict('VET_ON_HOLD', 'That vet cannot take consults now (account on hold)');
    if (!target.modes.includes(c.mode))
      throw conflict('MODE_NOT_OFFERED', `That vet does not offer ${c.mode} consults`);
    if (c.vetId === input.vetId) throw invalid('body.vetId', 'is already the vet');
    await this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.lockById(tx, id);
      if (row === null) throw new NotFoundError('Consultation');
      if (!(['HOLD', 'PENDING_PAYMENT', 'BOOKED'] as ConsultationStatus[]).includes(row.status))
        throw conflict('NOT_REASSIGNABLE', `A ${row.status} consultation cannot be reassigned`);
      const r = await this.repo.inSavepoint(tx, 'sp_reassign', async () => {
        await this.deps.vetsService.lockKeyShare(tx, input.vetId);
        return this.repo.patch(tx, id, row.status, { vetId: input.vetId });
      });
      if (!r.ok) throw conflict('VET_SLOT_CONFLICT', 'That vet is already booked at this time');
      await this.repo.addEvent(tx, {
        consultationId: id,
        type: 'REASSIGNED',
        actorType: 'STAFF',
        actorId: staff.userId,
        data: { from: row.vetId, to: input.vetId, reason: input.reason },
      });
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'consultation.reassigned',
        targetType: 'consultation',
        targetId: id,
        farmId: row.farmId,
        before: { vetId: row.vetId },
        after: { vetId: input.vetId },
        reason: input.reason,
      });
      if (row.vetId !== null)
        await this.deps.consultationsLifecycle.vetLost(
          tx,
          id,
          row.vetId,
          'REASSIGNED',
          input.reason,
        );
    });
    return this.adminGet(staff, id);
  }

  /** POST /admin/vet/consultations/{id}/cancel {reason} → CANCELLED_BY_VET (paid → full refund). */
  async adminCancel(staff: Staff, id: string, reason: string) {
    await this.visibleToStaff(staff, id, 'vets.manage');
    const out = await this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.lockById(tx, id);
      if (row === null) throw new NotFoundError('Consultation');
      if (row.status === 'HOLD') {
        await this.repo.expireHolds(tx, [id], reason);
        return { voidPayment: null };
      }
      if (!ADMIN_CANCELLABLE.includes(row.status))
        throw conflict('NOT_CANCELLABLE', `A ${row.status} consultation cannot be cancelled`);
      const moved = await this.life.move(tx, row, 'CANCELLED_BY_VET', staffOfActor(staff), {
        data: { cancelledBy: staff.userId },
        reason,
      });
      if (moved === null) throw conflict('CHANGED', 'The consultation changed; reload');
      if (PAID_OPEN.includes(row.status))
        await this.life.requestRefund(tx, moved, money(row.fee), 'VET_CANCEL', staffOfActor(staff));
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'consultation.cancelled',
        targetType: 'consultation',
        targetId: id,
        farmId: row.farmId,
        before: { status: row.status },
        after: { status: 'CANCELLED_BY_VET' },
        reason,
      });
      return { voidPayment: row.status === 'PENDING_PAYMENT' ? row.paymentId : null };
    });
    if (out.voidPayment !== null)
      await this.life.voidPayment(out.voidPayment, 'Consultation cancelled by FarmX');
    return this.adminGet(staff, id);
  }

  // ── for other features (through index.ts) ──

  consultNos(ids: readonly string[]): Promise<Map<string, string>> {
    return this.repo.consultNos(ids);
  }

  /** Blocked time per vet in [from, to) (the start moved back by the buffer). */
  async busy(vetIds: readonly string[], from: Date, to: Date) {
    const [rows, s] = await Promise.all([
      this.repo.busy(vetIds, from, to),
      this.deps.settingsService.snapshot(),
    ]);
    const out = new Map<string, { start: Date; end: Date }[]>();
    for (const r of rows) {
      if (r.vetId === null || r.slotStart === null || r.blockedUntil === null) continue;
      const list = out.get(r.vetId) ?? [];
      list.push({
        start: new Date(r.slotStart.getTime() - minutes(s.bufferMinutes)),
        end: r.blockedUntil,
      });
      out.set(r.vetId, list);
    }
    return out;
  }

  /** C-21a "recent consult" card of a farm (prescription / summary arrive in phase 5). */
  async recentForFarm(farmerUserId: string, farmId: string) {
    const [c] = await this.repo.listForFarmer({ farmerUserId, farmId, statuses: RECENT, take: 1 });
    if (c === undefined) return null;
    return {
      consultationId: c.id,
      consultNo: c.consultNo,
      status: c.status,
      shedName: (c.flockSnapshot as Partial<FlockSnapshot> | null)?.shedName ?? null,
      slot: slotView(c),
      rxNo: await this.deps.prescriptionsService.rxNoOf(c.id),
      summaryReady: (await this.deps.clinicalService.summaryReady([c.id])).has(c.id),
    };
  }

  /** Instant queue estimate for the home hero (null when nobody is online). */
  async waitEstimate(online: number | null): Promise<number | null> {
    if (online === null || online === 0) return null;
    const [waiting, s] = await Promise.all([
      this.repo.countWaiting(),
      this.deps.settingsService.snapshot(),
    ]);
    return waitMinutesOf(waiting, online, s);
  }

  /**
   * Inside an availability / leave edit, under the explicit FOR UPDATE on the vet row (#22 /
   * #38): the vet's future consults that `affects` touches — HOLDs expire, PENDING_PAYMENT /
   * BOOKED / ASSIGNED / IN_PROGRESS → 409 BOOKINGS_AFFECTED (enforce = false: only counted).
   */
  async guardVetChange(
    tx: Tx,
    vetId: string,
    affects: (c: { slotStart: Date; slotEnd: Date; mode: ConsultMode }) => boolean,
    opts: { enforce?: boolean } = {},
  ): Promise<number> {
    const rows = await this.repo.futureForVet(tx, vetId, new Date());
    const hit = rows.filter(
      (r) =>
        r.slotStart !== null &&
        r.slotEnd !== null &&
        affects({ slotStart: r.slotStart, slotEnd: r.slotEnd, mode: r.mode }),
    );
    const holds = hit.filter((r) => r.status === 'HOLD').map((r) => r.id);
    if (holds.length > 0) await this.repo.expireHolds(tx, holds, 'Vet availability changed');
    const kept = hit.filter((r) => PROTECTED_BOOKINGS.includes(r.status));
    if (kept.length > 0 && opts.enforce !== false)
      throw conflict(
        'BOOKINGS_AFFECTED',
        'Consultations are booked in this time; reassign or cancel them first',
        {
          consultations: kept.map((r) => ({
            consultationId: r.id,
            consultNo: r.consultNo,
            status: r.status,
            slotStart: r.slotStart?.toISOString() ?? null,
          })),
        },
      );
    return kept.length;
  }

  /** A farmer's consultation for a call (guarded; the caller checks status / mode). */
  callableByFarmer(farmer: Farmer, id: string) {
    return this.owned(farmer, id, 'write');
  }

  /** A vet's own consultation for a call. */
  callableByVet(staff: Staff, id: string) {
    return this.ownConsult(staff, id);
  }

  /** Chat: the vet's message during a live consult of this farm counts as vet activity. */
  async touchVetActivityForPair(tx: Tx, farmId: string, vetId: string): Promise<void> {
    await this.repo.touchVetActivityForPair(tx, farmId, vetId, new Date());
  }

  /** Chat: the latest consult that opens the farmer ⇄ vet chat (null = never consulted). */
  async latestConsulted(farmId: string, vetId: string): Promise<ConsultedRef | null> {
    return this.repo.latestConsulted(farmId, vetId);
  }

  async latestConsultedForPairs(
    pairs: readonly { farmId: string; vetId: string }[],
  ): Promise<(ConsultedRef & { farmId: string; vetId: string | null })[]> {
    return this.repo.latestConsultedForPairs(pairs);
  }

  /** RX / LT numbers from the shared per-year counter (inside the caller's transaction). */
  async nextDocNumber(tx: Tx, kind: 'RX' | 'LT'): Promise<string> {
    const year = istYear();
    return docNo(kind, year, await this.repo.nextNumber(tx, kind, year));
  }

  /** Clinical: a vet's patients (latest consult per farm within the window). */
  async patientsOf(vetId: string, since: Date): Promise<(ConsultedRef & { farmId: string })[]> {
    return this.repo.patientsOf(vetId, since);
  }

  /** Clinical: a farm's consult history (workspace, patient record). */
  async historyOfFarm(farmId: string, take: number, vetId?: string) {
    const rows = await this.repo.historyOfFarm(farmId, take, vetId);
    return rows.map((c) => ({
      consultationId: c.id,
      consultNo: c.consultNo,
      status: c.status,
      mode: c.mode,
      vetId: c.vetId,
      at: (c.slotStart ?? c.createdAt).toISOString(),
    }));
  }

  /** Clinical jobs: COMPLETED consults that ended in [from, to). */
  async completedBetween(
    from: Date,
    to: Date,
  ): Promise<{ id: string; vetId: string | null; endedAt: Date | null }[]> {
    return this.repo.completedBetween(from, to);
  }

  /** Clinical: the consult row for a vet's own consult (notes, follow-ups, workspace). */
  ownForVetUser(userId: string, id: string) {
    return this.visibleToVetUser(userId, id);
  }

  // ── D-81 vet app (batch reads; ids always come from the vet's own rows) ──

  async appRowsForVet(vetId: string, from: Date, to: Date, take: number) {
    return await this.repo.appRowsForVet(vetId, from, to, take);
  }

  async appRowsOfFarm(vetId: string, farmId: string, take: number) {
    return await this.repo.appRowsOfFarm(vetId, farmId, take);
  }

  async rowsByIds(ids: readonly string[]) {
    return ids.length === 0 ? [] : await this.repo.rowsByIds(ids);
  }

  async liveForVet(vetId: string) {
    return await this.repo.liveForVet(vetId);
  }

  async nextForVet(vetId: string, now = new Date()) {
    return await this.repo.nextForVet(vetId, now);
  }

  /** Events, attachments (signed read URLs) and consents of many consults. */
  async appExtras(ids: readonly string[]) {
    if (ids.length === 0) return { events: [], attachments: [], consents: [] };
    const [events, files, consents] = await Promise.all([
      this.repo.eventsOf(ids),
      this.repo.attachmentsOf(ids),
      this.repo.consentsOf(ids),
    ]);
    const urls = await this.deps.mediaClient.signRead(files.map((a) => a.mediaKey));
    return {
      events,
      attachments: files.map((a) => ({ ...a, url: urls[a.mediaKey] ?? null })),
      consents,
    };
  }

  /**
   * D-81 POST /vet/doctor/consultations/{id}/case-files: a snapshot / photo the vet keeps on the
   * consult (media receipt, purpose vet_clinical). The farmer's own edits never remove it.
   */
  async addCaseFile(staff: Staff, id: string, receipt: string): Promise<{ id: string }> {
    const c = await this.visibleToVetUser(staff.userId, id);
    if (!['ASSIGNED', 'IN_PROGRESS', 'COMPLETED'].includes(c.status))
      throw conflict('INVALID_TRANSITION', `A ${c.status} consultation takes no case files`);
    const f = this.deps.mediaClient.verify(receipt, staff.userId, 'body.receipt', 'vet_clinical');
    return this.deps.runInTransaction((tx) =>
      this.repo.addAttachment(tx, {
        consultationId: id,
        uploadedBy: staff.userId,
        kind: KIND_OF[f.kind],
        mediaKey: f.key,
        mime: f.mime,
        sizeBytes: f.size,
        fileName: f.fileName,
      }),
    );
  }

  /** Chat header: the live consult of this pair (call button). */
  async liveBetween(
    farmId: string,
    vetId: string,
  ): Promise<{ id: string; status: ConsultationStatus; mode: ConsultMode } | null> {
    return this.repo.liveBetween(farmId, vetId);
  }

  /** Chat / calls: who a consultation is between (system cards, pushes). */
  async pairOf(id: string) {
    const c = await this.repo.byId(id);
    if (c === null) throw new NotFoundError('Consultation');
    return {
      farmId: c.farmId,
      vetId: c.vetId,
      farmerUserId: c.farmerUserId,
      consultNo: c.consultNo,
    };
  }

  /** Reports: consult counts + fees per vet and status (created in the period). */
  completedIds(from: Date, to: Date): Promise<string[]> {
    return this.repo.completedIds(from, to);
  }

  async statsByVet(from: Date, to: Date) {
    return (await this.repo.statsByVet(from, to)).map((r) => ({
      vetId: r.vetId ?? '',
      status: r.status,
      count: r._count._all,
      fees: r._sum.fee?.toFixed(2) ?? '0.00',
    }));
  }

  /** Reports: completed consults of one vet (fee statement). */
  async completedOfVet(vetId: string, from: Date, to: Date) {
    return (await this.repo.completedOfVet(vetId, from, to)).map((c) => ({
      consultationId: c.id,
      consultNo: c.consultNo,
      mode: c.mode,
      bookingType: c.bookingType,
      fee: c.fee.toFixed(2),
      endedAt: c.endedAt?.toISOString() ?? null,
      farmId: c.farmId,
    }));
  }

  /** Review (phase 8): the farmer's COMPLETED consultation (404 not theirs; 409 not completed). */
  async forReview(
    farmer: Farmer,
    id: string,
  ): Promise<{ id: string; vetId: string; farmId: string; farmerUserId: string }> {
    const c = await this.owned(farmer, id, 'write');
    if (c.status !== 'COMPLETED' || c.vetId === null)
      throw conflict('NOT_COMPLETED', 'Only a completed consultation can be reviewed');
    return { id: c.id, vetId: c.vetId, farmId: c.farmId, farmerUserId: c.farmerUserId };
  }

  /** Socket consult.subscribe: a consult the farmer user may see (404 otherwise). */
  visibleToFarmerUser(userId: string, id: string) {
    return this.owned({ userId, requestId: 'ws', ip: null }, id, 'read');
  }

  /** Socket consult.subscribe: the vet user's own consult (404 otherwise). */
  async visibleToVetUser(userId: string, id: string) {
    const vet = await this.deps.vetsService.vetOfUser(userId);
    const c = await this.repo.byId(id);
    if (c?.vetId !== vet.id) throw new NotFoundError('Consultation');
    return c;
  }

  /**
   * D-81 realtime `sync`: the viewer's consults changed after `since` (oldest first, at most
   * `limit`; null = the latest `limit`). Index (vetId | farmerUserId, updatedAt).
   */
  async changedSince(
    viewer: { userId: string; role: 'VET' | 'FARMER' },
    since: Date | null,
    limit: number,
  ) {
    const owner =
      viewer.role === 'VET'
        ? { vetId: (await this.deps.vetsService.vetOfUser(viewer.userId)).id }
        : { farmerUserId: viewer.userId };
    // A first sync (no `since`) is just the newest `limit`; later ones page oldest first.
    const rows = await this.repo.changedSince(owner, since, since === null ? limit : limit + 1);
    return {
      items: rows.slice(0, limit).map((c) => ({
        consultationId: c.id,
        consultNo: c.consultNo,
        status: c.status,
        mode: c.mode,
        slotStart: c.slotStart?.toISOString() ?? null,
        updatedAt: c.updatedAt.toISOString(),
      })),
      hasMore: since !== null && rows.length > limit,
    };
  }

  /** A connected call / vet message counts as vet activity (auto-end, #40). */
  async touchVetActivity(tx: Tx, id: string): Promise<void> {
    await this.repo.touchVetActivity(tx, id, new Date());
  }

  // ── shared steps ──

  /** The consultation, after proving the caller may act for its STORED farm; else 404. */
  private async owned(farmer: Farmer, id: string, mode: 'read' | 'write') {
    const c = await this.repo.byId(id);
    if (c === null) throw new NotFoundError('Consultation');
    try {
      await this.deps.farmAccess.require(farmer.userId, c.farmId, mode);
    } catch (err) {
      if (err instanceof NotFoundError) throw new NotFoundError('Consultation');
      throw err;
    }
    return c;
  }

  private async lockedOwned(tx: Tx, c: ConsultationRow) {
    const row = await this.repo.lockById(tx, c.id);
    if (row?.farmId !== c.farmId) throw new NotFoundError('Consultation');
    return row;
  }

  /** The doctor's own consultation (another vet's → 404). */
  private async ownConsult(staff: Staff, id: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const c = await this.repo.byId(id);
    if (c?.vetId !== vet.id) throw new NotFoundError('Consultation');
    return c;
  }

  private async lockedOwn(tx: Tx, c: ConsultationRow) {
    const row = await this.repo.lockById(tx, c.id);
    if (row?.vetId !== c.vetId) throw new NotFoundError('Consultation');
    return row;
  }

  /** Admin scope: the consult's vet must be visible (a vet-less instant request: GLOBAL only). */
  private async visibleToStaff(staff: Staff, id: string, key: 'vets.view' | 'vets.manage') {
    const c = await this.repo.byId(id);
    if (c === null) throw new NotFoundError('Consultation');
    if (c.vetId === null) {
      if (!staff.access.isGlobal(key)) {
        if (staff.access.isGlobal('vets.view')) throw new ForbiddenError();
        throw new NotFoundError('Consultation');
      }
      return c;
    }
    try {
      await this.deps.vetsService.visibleVet(staff, c.vetId, key);
    } catch (err) {
      if (err instanceof NotFoundError) throw new NotFoundError('Consultation');
      throw err;
    }
    return c;
  }

  /**
   * Context ids (#44 / #54): the order must belong to the guarded farm (else 404) and the variant
   * must be one of its lines (422); an rxId / repeatPlanId must be of the guarded farm (else 404).
   */
  private async checkContext(farm: FarmRef, ctx: ConsultContext | undefined) {
    if (ctx === undefined) return null;
    if (ctx.rxId !== undefined)
      await this.deps.prescriptionsService.requireOfFarm(ctx.rxId, farm.farmId);
    if (ctx.repeatPlanId !== undefined)
      await this.deps.repeatsService.requireOfFarm(ctx.repeatPlanId, farm.farmId);
    if (ctx.orderId === undefined) {
      if (ctx.variantId !== undefined)
        throw invalid('body.context.variantId', 'needs context.orderId');
      return ctx;
    }
    const order = await this.deps.orderClient.view(ctx.orderId);
    if (order?.farmId !== farm.farmId) throw new NotFoundError('Order');
    if (ctx.variantId !== undefined && !order.lines.some((l) => l.variantId === ctx.variantId))
      throw invalid('body.context.variantId', 'is not a line of this order');
    return { ...ctx, orderNo: order.orderNo };
  }

  /** The payment intent of a PENDING_PAYMENT consult (idempotent per consultation). */
  private async intentFor(c: ConsultationRow): Promise<PaymentCheckout> {
    const payment = await this.deps.paymentClient.createVetPayment({
      referenceType: 'CONSULTATION',
      referenceId: c.id,
      userId: c.farmerUserId,
      amountPaise: paiseOf(money(c.fee)),
      expiresAt: c.paymentExpiresAt ?? new Date(Date.now() + minutes(10)),
    });
    if (c.paymentId === null) await this.repo.setPaymentId(c.id, payment.paymentId);
    return payment;
  }

  /** 409 SLOT_TAKEN with the vet's next free slots. */
  private async slotTaken(vetId: string | null, after: Date, mode: ConsultMode) {
    const alternatives =
      vetId === null ? [] : await this.deps.directoryService.alternatives(vetId, after, mode);
    return conflict('SLOT_TAKEN', 'That slot was just taken; pick another one', { alternatives });
  }

  private holdView(
    c: ConsultationRow,
    vet: {
      id: string;
      name: string;
      photoUrl: string | null;
      degrees: string[];
      title: string | null;
    },
  ) {
    return {
      consultationId: c.id,
      consultNo: c.consultNo,
      status: c.status,
      mode: c.mode,
      holdExpiresAt: c.holdExpiresAt?.toISOString() ?? null,
      slot: slotView(c),
      vet: {
        vetId: vet.id,
        name: vet.name,
        photoUrl: vet.photoUrl,
        degrees: vet.degrees,
        title: vet.title,
      },
      fee: money(c.fee),
      feeQuoteVersion: c.feeQuoteVersion,
    };
  }

  private async page(rows: ConsultationRow[], limit: number) {
    const page = rows.slice(0, limit);
    const vets = await this.deps.vetsService.briefs(
      page.map((c) => c.vetId).filter((v): v is string => v !== null),
    );
    return {
      items: page.map((c) => cardOf(c, vets)),
      nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
      limit,
    };
  }

  /** The full consultation view (farmer / doctor / admin). */
  private async detail(c: ConsultationRow) {
    const [vets, attachments, consents, call, ahead] = await Promise.all([
      this.deps.vetsService.briefs(c.vetId === null ? [] : [c.vetId]),
      this.repo.attachments(c.id),
      this.repo.consents(c.id),
      this.deps.callsService.latestFor(c.id),
      c.status === 'WAITING' && c.firstQueuedAt !== null
        ? this.repo.queueAhead(c.firstQueuedAt)
        : Promise.resolve(null),
    ]);
    const urls = await this.deps.mediaClient.signRead(attachments.map((a) => a.mediaKey));
    const voice = modeViews(this.deps.config).find((m) => m.mode === 'VOICE')?.available === true;
    const now = new Date();
    return {
      consultationId: c.id,
      consultNo: c.consultNo,
      status: c.status,
      statusReason: c.statusReason,
      bookingType: c.bookingType,
      mode: c.mode,
      farmId: c.farmId,
      flock: flockView(c),
      vet: vetView(c.vetId === null ? undefined : vets.get(c.vetId), c.vetId),
      slot: slotView(c),
      fee: money(c.fee),
      feeQuoteVersion: c.feeQuoteVersion,
      holdExpiresAt: c.holdExpiresAt?.toISOString() ?? null,
      paymentExpiresAt: c.paymentExpiresAt?.toISOString() ?? null,
      payment: { paymentId: c.paymentId, required: c.status === 'PENDING_PAYMENT' },
      queue:
        c.status === 'WAITING'
          ? { position: (ahead ?? 0) + 1, waitingSince: c.firstQueuedAt?.toISOString() ?? null }
          : null,
      call,
      canCall: voice && c.mode === 'VOICE' && c.status === 'IN_PROGRESS',
      canCancel: FARMER_CANCELLABLE.includes(c.status),
      canReschedule: c.status === 'BOOKED' && (c.slotStart?.getTime() ?? 0) > now.getTime(),
      canSwitchMode: MODE_SWITCHABLE.includes(c.status),
      refund:
        c.refundStatus === null
          ? null
          : {
              status: c.refundStatus,
              amount: c.refundAmount === null ? null : money(c.refundAmount),
            },
      observation: c.observation,
      attachments: attachments.map((a) => ({
        id: a.id,
        kind: a.kind,
        mime: a.mime,
        sizeBytes: a.sizeBytes,
        fileName: a.fileName,
        url: urls[a.mediaKey] ?? null,
      })),
      share: {
        purchasesAndRx: consents.get('PURCHASES_AND_RX') ?? false,
        rxHistory: consents.get('RX_HISTORY') ?? false,
      },
      context: (c.context as ConsultContext | null) ?? null,
      whatsappReminder: c.whatsappReminder,
      startedAt: c.startedAt?.toISOString() ?? null,
      endedAt: c.endedAt?.toISOString() ?? null,
      createdAt: c.createdAt.toISOString(),
    };
  }
}

/** The latest consult that opens a farmer ⇄ vet chat. */
export interface ConsultedRef {
  id: string;
  consultNo: string;
  status: ConsultationStatus;
  slotStart: Date | null;
  endedAt?: Date | null;
  createdAt: Date;
}

/** True when `err` is a ConflictError with this details.reason. */
const isReason = (err: unknown, reason: string): boolean =>
  (err as { details?: { reason?: string } } | null)?.details?.reason === reason;
