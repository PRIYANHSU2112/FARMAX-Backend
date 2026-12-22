import { type Tx, prismaErrorCode } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import { type Violation, violationOf } from './consultations.rules.js';
import {
  type ConsultationStatus,
  type ConsultEventType,
  OPEN_STATUSES,
  SLOT_BLOCKING,
  type VetDocKind,
} from './consultations.types.js';

export type ConsultationRow = NonNullable<Awaited<ReturnType<ConsultationsRepository['byId']>>>;

/** Consults that really happened or are booked: they open the farmer ⇄ vet chat. */
const CONSULTED: readonly ConsultationStatus[] = [
  'BOOKED',
  'ASSIGNED',
  'IN_PROGRESS',
  'COMPLETED',
  'NO_SHOW_FARMER',
];

export type SavepointResult<T> = { ok: true; value: T } | { ok: false; violation: Violation };

/** `consultations` + events, consents, attachments and the per-year document counters. */
export class ConsultationsRepository {
  constructor(private readonly deps: { db: Database }) {}

  private client(tx?: Tx) {
    return tx ?? this.deps.db;
  }

  byId(id: string, tx?: Tx) {
    return this.client(tx).consultation.findUnique({ where: { id } });
  }

  /** The row under FOR UPDATE (status decisions that read before they write). */
  async lockById(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "consultations" WHERE "id" = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) return null;
    return tx.consultation.findUnique({ where: { id } });
  }

  /**
   * Next per-year number (VC / RX / LT): one atomic upsert inside the business transaction, so a
   * rollback returns the number and the sequence stays gap-free.
   */
  async nextNumber(tx: Tx, kind: VetDocKind, year: number): Promise<number> {
    const rows = await tx.$queryRaw<{ lastNo: number }[]>`
      INSERT INTO "vet_doc_counters" ("kind", "year", "lastNo")
      VALUES (${kind}::"VetDocKind", ${year}, 1)
      ON CONFLICT ("kind", "year") DO UPDATE SET "lastNo" = "vet_doc_counters"."lastNo" + 1
      RETURNING "lastNo"`;
    const n = rows[0]?.lastNo;
    if (n === undefined) throw new Error('document counter returned no row');
    return n;
  }

  /**
   * Runs `work` inside a SAVEPOINT (D-63 #19). A constraint error rolls back to the savepoint and
   * comes back as a Violation, so the outer transaction stays usable; other errors are rethrown.
   */
  async inSavepoint<T>(tx: Tx, name: string, work: () => Promise<T>): Promise<SavepointResult<T>> {
    await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
    try {
      const value = await work();
      await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
      return { ok: true, value };
    } catch (err) {
      await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
      const violation = violationOf(err);
      if (violation === null) throw err;
      return { ok: false, violation };
    }
  }

  create(tx: Tx, data: Prisma.ConsultationUncheckedCreateInput) {
    return tx.consultation.create({ data });
  }

  /**
   * Conditional status change: `WHERE id AND status = from` (0 rows → null). prevStatus = from.
   * The DB trigger checks (from → to) against vet_state_transitions as well.
   */
  async transition(
    tx: Tx,
    id: string,
    from: ConsultationStatus,
    to: ConsultationStatus,
    data: Prisma.ConsultationUncheckedUpdateInput = {},
  ) {
    try {
      return await tx.consultation.update({
        where: { id, status: from },
        data: { ...data, status: to, prevStatus: from, version: { increment: 1 } },
      });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') return null;
      throw err;
    }
  }

  /** Plain field update (no status change), conditional on the status the caller read. */
  async patch(
    tx: Tx,
    id: string,
    status: ConsultationStatus,
    data: Prisma.ConsultationUncheckedUpdateInput,
  ) {
    try {
      return await tx.consultation.update({
        where: { id, status },
        data: { ...data, version: { increment: 1 } },
      });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') return null;
      throw err;
    }
  }

  /** A new hold replaces the farmer's previous one (same transaction, before the insert). */
  expireFarmerHolds(tx: Tx, farmerUserId: string) {
    return tx.consultation.updateMany({
      where: { farmerUserId, status: 'HOLD' },
      data: { status: 'EXPIRED', prevStatus: 'HOLD', statusReason: 'Replaced by a new hold' },
    });
  }

  /** Store the payment of a confirm that crashed before saving it (first writer wins). */
  setPaymentId(id: string, paymentId: string, tx?: Tx) {
    return this.client(tx).consultation.updateMany({
      where: { id, paymentId: null },
      data: { paymentId },
    });
  }

  /** One refund decision per consultation (refundStatus NULL guard). */
  async markRefundRequested(tx: Tx, id: string, amount: string): Promise<boolean> {
    const n = await tx.consultation.updateMany({
      where: { id, refundStatus: null },
      data: { refundStatus: 'REQUESTED', refundAmount: amount },
    });
    return n.count === 1;
  }

  setRefundOutcome(tx: Tx, id: string, status: 'PROCESSED' | 'FAILED') {
    return tx.consultation.updateMany({
      where: { id, refundStatus: 'REQUESTED' },
      data: { refundStatus: status },
    });
  }

  addEvent(
    tx: Tx,
    e: {
      consultationId: string;
      type: ConsultEventType;
      fromStatus?: ConsultationStatus | null;
      toStatus?: ConsultationStatus | null;
      actorType: 'FARMER' | 'VET' | 'STAFF' | 'SYSTEM';
      actorId: string | null;
      data?: Prisma.InputJsonValue;
    },
  ) {
    return tx.consultationEvent.create({ data: e });
  }

  addConsent(
    tx: Tx,
    c: {
      consultationId: string;
      type: 'PURCHASES_AND_RX' | 'RX_HISTORY';
      granted: boolean;
      actorUserId: string;
    },
  ) {
    return tx.consultationConsent.create({ data: c });
  }

  /** The current answer per consent type (latest row wins). */
  async consents(consultationId: string, tx?: Tx) {
    const rows = await this.client(tx).consultationConsent.findMany({
      where: { consultationId },
      orderBy: { createdAt: 'desc' },
      select: { type: true, granted: true, createdAt: true },
    });
    const out = new Map<string, boolean>();
    for (const r of rows) if (!out.has(r.type)) out.set(r.type, r.granted);
    return out;
  }

  /** Replace the active attachments (old ones are soft-removed, never deleted). */
  async replaceAttachments(
    tx: Tx,
    consultationId: string,
    uploadedBy: string,
    files: {
      kind: 'IMAGE' | 'VIDEO' | 'PDF';
      mediaKey: string;
      mime: string;
      sizeBytes: number;
      fileName: string | null;
    }[],
  ): Promise<void> {
    // Only the uploader's own files: the vet's case files (D-81) stay when the farmer edits.
    await tx.consultAttachment.updateMany({
      where: { consultationId, uploadedBy, removedAt: null },
      data: { removedAt: new Date() },
    });
    if (files.length > 0)
      await tx.consultAttachment.createMany({
        data: files.map((f) => ({ ...f, consultationId, uploadedBy })),
      });
  }

  attachments(consultationId: string) {
    return this.deps.db.consultAttachment.findMany({
      where: { consultationId, removedAt: null },
      orderBy: { createdAt: 'asc' },
      select: { id: true, kind: true, mediaKey: true, mime: true, sizeBytes: true, fileName: true },
    });
  }

  /** D-81 vet app: a case file (snapshot, photo) added by the vet. */
  addAttachment(
    tx: Tx,
    data: {
      consultationId: string;
      uploadedBy: string;
      kind: 'IMAGE' | 'VIDEO' | 'PDF';
      mediaKey: string;
      mime: string;
      sizeBytes: number;
      fileName: string | null;
    },
  ) {
    return tx.consultAttachment.create({ data, select: { id: true } });
  }

  // ── D-81 vet app batch reads (ids always come from the vet's own rows) ──

  /** A vet's consults with a slot in [from, to), newest first (index vetId, slotStart). */
  appRowsForVet(vetId: string, from: Date, to: Date, take: number) {
    return this.deps.db.consultation.findMany({
      where: { vetId, slotStart: { gte: from, lt: to } },
      orderBy: { slotStart: 'desc' },
      take,
    });
  }

  /** A vet's consults of one farm, newest first (index farmId, createdAt). */
  appRowsOfFarm(vetId: string, farmId: string, take: number) {
    return this.deps.db.consultation.findMany({
      where: { farmId, vetId },
      orderBy: { createdAt: 'desc' },
      take,
    });
  }

  rowsByIds(ids: readonly string[]) {
    return this.deps.db.consultation.findMany({ where: { id: { in: [...ids] } } });
  }

  /** The vet's running or just accepted consult (one at most, partial unique index). */
  liveForVet(vetId: string) {
    return this.deps.db.consultation.findFirst({
      where: { vetId, status: { in: ['ASSIGNED', 'IN_PROGRESS'] } },
    });
  }

  /** The next booked consult from `now`. */
  nextForVet(vetId: string, now: Date) {
    return this.deps.db.consultation.findFirst({
      where: { vetId, status: 'BOOKED', slotStart: { gte: now } },
      orderBy: { slotStart: 'asc' },
    });
  }

  eventsOf(ids: readonly string[]) {
    return this.deps.db.consultationEvent.findMany({
      where: { consultationId: { in: [...ids] } },
      orderBy: { createdAt: 'asc' },
      select: { consultationId: true, type: true, toStatus: true, createdAt: true },
    });
  }

  attachmentsOf(ids: readonly string[]) {
    return this.deps.db.consultAttachment.findMany({
      where: { consultationId: { in: [...ids] }, removedAt: null },
      orderBy: { createdAt: 'asc' },
      select: { id: true, consultationId: true, kind: true, mediaKey: true, fileName: true },
    });
  }

  consentsOf(ids: readonly string[]) {
    return this.deps.db.consultationConsent.findMany({
      where: { consultationId: { in: [...ids] } },
      orderBy: { createdAt: 'asc' },
      select: { consultationId: true, type: true, granted: true },
    });
  }

  events(consultationId: string) {
    return this.deps.db.consultationEvent.findMany({
      where: { consultationId },
      orderBy: { createdAt: 'asc' },
      select: {
        type: true,
        fromStatus: true,
        toStatus: true,
        actorType: true,
        data: true,
        createdAt: true,
      },
    });
  }

  // ── slot / availability queries ──

  /** Time each vet is already blocked between `from` and `to` (slot lists, "Any vet"). */
  busy(vetIds: readonly string[], from: Date, to: Date) {
    if (vetIds.length === 0) return Promise.resolve([]);
    return this.deps.db.consultation.findMany({
      where: {
        vetId: { in: [...vetIds] },
        status: { in: [...SLOT_BLOCKING] },
        slotStart: { not: null, lt: to },
        blockedUntil: { gt: from },
      },
      select: { vetId: true, slotStart: true, blockedUntil: true },
    });
  }

  /** The vet's future slot-blocking consults (under the caller's FOR UPDATE on the vet). */
  futureForVet(tx: Tx, vetId: string, now: Date) {
    return tx.consultation.findMany({
      where: {
        vetId,
        status: { in: [...SLOT_BLOCKING] },
        blockedUntil: { gt: now },
      },
      select: {
        id: true,
        consultNo: true,
        status: true,
        mode: true,
        slotStart: true,
        slotEnd: true,
      },
      orderBy: { slotStart: 'asc' },
    });
  }

  expireHolds(tx: Tx, ids: readonly string[], reason: string) {
    return tx.consultation.updateMany({
      where: { id: { in: [...ids] }, status: 'HOLD' },
      data: { status: 'EXPIRED', prevStatus: 'HOLD', statusReason: reason },
    });
  }

  /** Another live consult of the farmer created after `after` (late-capture rebook check, #41). */
  countOpenNewer(tx: Tx, farmerUserId: string, after: Date, excludeId: string) {
    return tx.consultation.count({
      where: {
        farmerUserId,
        id: { not: excludeId },
        status: { in: [...OPEN_STATUSES] },
        createdAt: { gt: after },
      },
    });
  }

  /** Requests ahead of `firstQueuedAt` in the instant queue (position = this + 1). */
  queueAhead(firstQueuedAt: Date) {
    return this.deps.db.consultation.count({
      where: { status: 'WAITING', firstQueuedAt: { lt: firstQueuedAt } },
    });
  }

  countWaiting() {
    return this.deps.db.consultation.count({ where: { status: 'WAITING' } });
  }

  // ── lists (keyset on id desc; ids are UUIDv7, so newest first) ──

  listForFarmer(q: {
    farmerUserId: string;
    farmId?: string;
    statuses?: readonly ConsultationStatus[];
    cursor?: string;
    take: number;
  }) {
    return this.deps.db.consultation.findMany({
      where: {
        farmerUserId: q.farmerUserId,
        ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
        ...(q.statuses === undefined ? {} : { status: { in: [...q.statuses] } }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  listForVet(q: {
    vetId: string;
    from?: Date;
    to?: Date;
    status?: ConsultationStatus;
    cursor?: string;
    take: number;
  }) {
    return this.deps.db.consultation.findMany({
      where: {
        vetId: q.vetId,
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.from === undefined ? {} : { slotStart: { gte: q.from, lt: q.to } }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  adminList(q: {
    status?: ConsultationStatus;
    vetIds?: readonly string[];
    farmId?: string;
    from?: Date;
    to?: Date;
    cursor?: string;
    take: number;
  }) {
    return this.deps.db.consultation.findMany({
      where: {
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.vetIds === undefined ? {} : { vetId: { in: [...q.vetIds] } }),
        ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
        ...(q.from === undefined && q.to === undefined
          ? {}
          : { createdAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lt: q.to } : {}) } }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  /** Consultations booked in a range per status and mode (index: createdAt, status). */
  async stats(createdAt: { gte: Date; lt: Date }, vetIds?: readonly string[]) {
    const rows = await this.deps.db.consultation.groupBy({
      by: ['status', 'mode'],
      where: { createdAt, ...(vetIds === undefined ? {} : { vetId: { in: [...vetIds] } }) },
      _count: { _all: true },
    });
    return rows.map((r) => ({ status: r.status, mode: r.mode, count: r._count._all }));
  }

  /** Consultation numbers by id (admin lists). */
  async consultNos(ids: readonly string[]): Promise<Map<string, string>> {
    const rows = await this.deps.db.consultation.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, consultNo: true },
    });
    return new Map(rows.map((r) => [r.id, r.consultNo]));
  }

  /** The instant queue, oldest first. */
  queue(take: number) {
    return this.deps.db.consultation.findMany({
      where: { status: 'WAITING' },
      orderBy: [{ firstQueuedAt: 'asc' }, { id: 'asc' }],
      take,
    });
  }

  // ── jobs (ids only; each row is then settled in its own transaction) ──

  dueIds(where: Prisma.ConsultationWhereInput, take = 100) {
    return this.deps.db.consultation.findMany({
      where,
      select: { id: true },
      orderBy: { id: 'asc' },
      take,
    });
  }

  /** Set-based hold expiry (HOLD → EXPIRED; the trigger checks every row). */
  expireDueHolds(now: Date) {
    return this.deps.db.consultation.updateMany({
      where: { status: 'HOLD', holdExpiresAt: { lte: now } },
      data: { status: 'EXPIRED', prevStatus: 'HOLD', statusReason: 'Hold expired' },
    });
  }

  /** Claim a reminder once (reminderSentAt NULL guard). */
  async claimReminder(tx: Tx, id: string, now: Date): Promise<boolean> {
    const n = await tx.consultation.updateMany({
      where: { id, status: 'BOOKED', reminderSentAt: null },
      data: { reminderSentAt: now },
    });
    return n.count === 1;
  }

  /** A vet chat message during a live consult of that farm counts as vet activity (#40). */
  touchVetActivityForPair(tx: Tx, farmId: string, vetId: string, at: Date) {
    return tx.consultation.updateMany({
      where: { farmId, vetId, status: { in: ['ASSIGNED', 'IN_PROGRESS'] } },
      data: { lastVetActivityAt: at },
    });
  }

  /** The latest consult of a farm with a vet that actually took place / is booked (DM window). */
  latestConsulted(farmId: string, vetId: string) {
    return this.deps.db.consultation.findFirst({
      where: { farmId, vetId, status: { in: [...CONSULTED] } },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        consultNo: true,
        status: true,
        slotStart: true,
        endedAt: true,
        createdAt: true,
      },
    });
  }

  /** The latest consulted consult per (farm, vet) pair ("My doctors" list). */
  /** Changed after `since` (oldest first); null → the newest `take`, returned oldest first. */
  async changedSince(
    owner: { vetId: string } | { farmerUserId: string },
    since: Date | null,
    take: number,
  ) {
    const select = {
      id: true,
      consultNo: true,
      status: true,
      mode: true,
      slotStart: true,
      updatedAt: true,
    } as const;
    if (since !== null)
      return this.deps.db.consultation.findMany({
        where: { ...owner, updatedAt: { gt: since } },
        orderBy: { updatedAt: 'asc' },
        take,
        select,
      });
    const rows = await this.deps.db.consultation.findMany({
      where: owner,
      orderBy: { updatedAt: 'desc' },
      take,
      select,
    });
    return rows.reverse();
  }

  latestConsultedForPairs(pairs: readonly { farmId: string; vetId: string }[]) {
    if (pairs.length === 0) return Promise.resolve([]);
    return this.deps.db.consultation.findMany({
      where: {
        OR: pairs.map((p) => ({ farmId: p.farmId, vetId: p.vetId })),
        status: { in: [...CONSULTED] },
      },
      orderBy: { createdAt: 'desc' },
      distinct: ['farmId', 'vetId'],
      select: {
        farmId: true,
        vetId: true,
        id: true,
        consultNo: true,
        status: true,
        slotStart: true,
        createdAt: true,
      },
    });
  }

  /** A vet's patients: the latest consulted consult per farm (newest first). */
  patientsOf(vetId: string, since: Date) {
    return this.deps.db.consultation.findMany({
      where: { vetId, status: { in: [...CONSULTED] }, createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      distinct: ['farmId'],
      select: {
        farmId: true,
        id: true,
        consultNo: true,
        status: true,
        slotStart: true,
        createdAt: true,
      },
      take: 200,
    });
  }

  /** Consults of a farm (newest first), optionally with one vet only. */
  historyOfFarm(farmId: string, take: number, vetId?: string) {
    return this.deps.db.consultation.findMany({
      where: { farmId, status: { in: [...CONSULTED] }, ...(vetId === undefined ? {} : { vetId }) },
      orderBy: { createdAt: 'desc' },
      take,
      select: {
        id: true,
        consultNo: true,
        status: true,
        mode: true,
        vetId: true,
        slotStart: true,
        endedAt: true,
        createdAt: true,
      },
    });
  }

  /** COMPLETED consults that ended in [from, to) (notes reminders). */
  completedBetween(from: Date, to: Date) {
    return this.deps.db.consultation.findMany({
      where: { status: 'COMPLETED', endedAt: { gte: from, lt: to } },
      select: { id: true, vetId: true, endedAt: true },
      take: 500,
    });
  }

  /** Reports: consults per vet and status that ended / were created in [from, to). */
  /** D-76 #62: COMPLETED consultations created in [from, to). */
  async completedIds(from: Date, to: Date): Promise<string[]> {
    const rows = await this.deps.db.consultation.findMany({
      where: { status: 'COMPLETED', createdAt: { gte: from, lt: to } },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  statsByVet(from: Date, to: Date) {
    return this.deps.db.consultation.groupBy({
      by: ['vetId', 'status'],
      where: {
        vetId: { not: null },
        createdAt: { gte: from, lt: to },
        status: {
          in: [
            'COMPLETED',
            'NO_SHOW_VET',
            'NO_SHOW_FARMER',
            'CANCELLED_BY_VET',
            'CANCELLED_BY_FARMER',
          ],
        },
      },
      _count: { _all: true },
      _sum: { fee: true },
    });
  }

  /** Reports: a vet's completed consults in [from, to) (fee statement). */
  completedOfVet(vetId: string, from: Date, to: Date) {
    return this.deps.db.consultation.findMany({
      where: { vetId, status: 'COMPLETED', endedAt: { gte: from, lt: to } },
      select: {
        id: true,
        consultNo: true,
        mode: true,
        bookingType: true,
        fee: true,
        endedAt: true,
        farmId: true,
      },
      orderBy: { endedAt: 'asc' },
      take: 1000,
    });
  }

  /** The live consult (ASSIGNED / IN_PROGRESS) of a farm with a vet, if any. */
  liveBetween(farmId: string, vetId: string) {
    return this.deps.db.consultation.findFirst({
      where: { farmId, vetId, status: { in: ['ASSIGNED', 'IN_PROGRESS'] } },
      select: { id: true, status: true, mode: true },
    });
  }

  touchVetActivity(tx: Tx, id: string, at: Date) {
    return tx.consultation.updateMany({
      where: { id, status: { in: ['ASSIGNED', 'IN_PROGRESS'] } },
      data: { lastVetActivityAt: at },
    });
  }
}
