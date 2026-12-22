import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import type { VetKind, VetStatus } from './vets.types.js';

/** `vets` + `vet_documents`. */
export class VetsRepository {
  constructor(private readonly deps: { db: Database }) {}

  byId(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).vet.findUnique({ where: { id } });
  }

  byUserId(userId: string) {
    return this.deps.db.vet.findUnique({ where: { userId } });
  }

  /**
   * Admin list (newest first, keyset on id). `nodeIds` = the warehouses a scoped caller covers
   * (only FARMX vets there); undefined = GLOBAL (every vet).
   */
  list(q: {
    status?: VetStatus;
    kind?: VetKind;
    nodeId?: string;
    q?: string;
    nodeIds?: readonly string[];
    cursor?: string;
    take: number;
  }) {
    const where: Prisma.VetWhereInput = {
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.kind === undefined ? {} : { kind: q.kind }),
      ...(q.nodeId === undefined ? {} : { nodeId: q.nodeId }),
      ...(q.q === undefined
        ? {}
        : {
            OR: [
              { name: { contains: q.q, mode: 'insensitive' } },
              { registrationNo: { contains: q.q, mode: 'insensitive' } },
            ],
          }),
      ...(q.nodeIds === undefined ? {} : { kind: 'FARMX', nodeId: { in: [...q.nodeIds] } }),
    };
    return this.deps.db.vet.findMany({
      where,
      orderBy: { id: 'desc' },
      take: q.take,
      ...(q.cursor === undefined ? {} : { cursor: { id: q.cursor }, skip: 1 }),
    });
  }

  /** Vets per status and kind + not verified yet (`nodeIds` as in {@link list}). */
  async stats(nodeIds?: readonly string[]) {
    const where: Prisma.VetWhereInput =
      nodeIds === undefined ? {} : { kind: 'FARMX', nodeId: { in: [...nodeIds] } };
    const [rows, unverified] = await Promise.all([
      this.deps.db.vet.groupBy({ by: ['status', 'kind'], where, _count: { _all: true } }),
      this.deps.db.vet.count({ where: { ...where, registrationVerifiedAt: null } }),
    ]);
    return {
      rows: rows.map((r) => ({ status: r.status, kind: r.kind, count: r._count._all })),
      unverified,
    };
  }

  /** Vets farmers may see: ACTIVE, linked to a staff account, registration verified and valid. */
  bookable(today: Date) {
    return this.deps.db.vet.findMany({
      where: {
        status: 'ACTIVE',
        userId: { not: null },
        registrationVerifiedAt: { not: null },
        registrationValidTill: { gte: today },
        // D-81: the linked account is not ACTIVE in auth, or staff paused its app access.
        accountHold: null,
        appAccessSuspendedAt: null,
      },
      orderBy: { id: 'asc' },
    });
  }

  create(tx: Tx, data: Prisma.VetUncheckedCreateInput) {
    return tx.vet.create({ data });
  }

  async update(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.VetUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const n = await tx.vet.updateMany({
      where: { id, version },
      data: { ...data, version: { increment: 1 } },
    });
    return n.count === 1;
  }

  /** Conditional status change (the transition trigger is the backstop). */
  async changeStatus(
    tx: Tx,
    id: string,
    to: VetStatus,
    allowedFrom: readonly VetStatus[],
    reason: string,
  ): Promise<boolean> {
    const current = await tx.vet.findUnique({ where: { id }, select: { status: true } });
    if (current === null || !allowedFrom.includes(current.status)) return false;
    const n = await tx.vet.updateMany({
      where: { id, status: current.status },
      data: {
        status: to,
        prevStatus: current.status,
        statusReason: reason,
        version: { increment: 1 },
      },
    });
    return n.count === 1;
  }

  async verify(tx: Tx, id: string, version: number, by: string): Promise<boolean> {
    const n = await tx.vet.updateMany({
      where: { id, version, registrationVerifiedAt: null },
      data: {
        registrationVerifiedAt: new Date(),
        registrationVerifiedBy: by,
        version: { increment: 1 },
      },
    });
    return n.count === 1;
  }

  /** Explicit row lock: availability / status edits (bookings hold FOR KEY SHARE, phase 3). */
  async lockForUpdate(tx: Tx, id: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "vets" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return rows.length === 1;
  }

  /**
   * FOR KEY SHARE on the vet row (D-63 #50): every booking path holds it, so it serialises with
   * an availability / leave edit (explicit FOR UPDATE) but never blocks routine vet updates.
   */
  async lockKeyShare(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<
      {
        id: string;
        status: VetStatus;
        modes: string[];
        nodeId: string | null;
        userId: string | null;
        version: number;
        /** D-81: account not ACTIVE in auth, or app access paused: farmers cannot book. */
        held: boolean;
      }[]
    >`
      SELECT "id", "status", "modes"::text[] AS "modes", "nodeId", "userId", "version",
             ("accountHold" IS NOT NULL OR "appAccessSuspendedAt" IS NOT NULL) AS "held"
      FROM "vets" WHERE "id" = ${id}::uuid FOR KEY SHARE`;
    return rows[0] ?? null;
  }

  /**
   * FOR SHARE on the vet row (Rx issue, #50): a registration block (UPDATE) waits until the issue
   * commits, so a lapsed vet can never sign.
   */
  async lockShare(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<
      {
        status: VetStatus;
        registrationValidTill: Date;
        registrationVerifiedAt: Date | null;
        name: string;
        council: string;
        registrationNo: string;
      }[]
    >`SELECT "status", "registrationValidTill", "registrationVerifiedAt", "name", "council", "registrationNo"
      FROM "vets" WHERE "id" = ${id}::uuid FOR SHARE`;
    return rows[0] ?? null;
  }

  /** Explicit FOR UPDATE on several vets, in id order (holiday edits; no deadlock between edits). */
  async lockManyForUpdate(tx: Tx, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await tx.$queryRaw`
      SELECT "id" FROM "vets" WHERE "id" = ANY(${[...ids].sort()}::uuid[]) ORDER BY "id" FOR UPDATE`;
  }

  /** Vets of these warehouses (a scoped staff caller's consultations). */
  idsOfNodes(nodeIds: readonly string[]) {
    return this.deps.db.vet.findMany({
      where: { kind: 'FARMX', nodeId: { in: [...nodeIds] } },
      select: { id: true },
    });
  }

  /** Name / photo / degrees of several vets (consultation cards; any status). */
  briefs(ids: readonly string[]) {
    return this.deps.db.vet.findMany({
      where: { id: { in: [...ids] } },
      select: {
        id: true,
        name: true,
        photoUrl: true,
        degrees: true,
        title: true,
        userId: true,
        linkedUserType: true,
        ratingSum: true,
        ratingCount: true,
      },
    });
  }

  /** A finished consultation (Top Rated rule, cards). */
  async bumpConsultCount(tx: Tx, id: string): Promise<void> {
    await tx.vet.update({ where: { id }, data: { consultCount: { increment: 1 } } });
  }

  /** Rating totals (review create / hide / unhide), in the caller's transaction. */
  async adjustRating(tx: Tx, id: string, sum: number, count: number): Promise<void> {
    await tx.vet.update({
      where: { id },
      data: { ratingSum: { increment: sum }, ratingCount: { increment: count } },
    });
  }

  /** Vets a holiday applies to: every live vet (global) or the vets of one warehouse. */
  idsForHoliday(nodeId: string | null, tx?: Tx) {
    return (tx ?? this.deps.db).vet.findMany({
      where: {
        status: { in: ['ACTIVE', 'ON_LEAVE'] },
        ...(nodeId === null ? {} : { nodeId }),
      },
      select: { id: true },
    });
  }

  /** ACTIVE / ON_LEAVE vets whose registration ended before `today`. */
  expiring(today: Date) {
    return this.deps.db.vet.findMany({
      where: { status: { in: ['ACTIVE', 'ON_LEAVE'] }, registrationValidTill: { lt: today } },
      select: { id: true, status: true, registrationValidTill: true },
      take: 500,
    });
  }

  // ── documents ──

  // ── D-81: linked account, app access, account hold, renewal, reminders ──

  /** Link an account (unique userId: an account already linked elsewhere → unique violation). */
  async linkAccount(
    tx: Tx,
    id: string,
    userId: string,
    linkedUserType: 'VET' | 'INTERNAL',
  ): Promise<void> {
    await tx.vet.update({
      where: { id },
      data: { userId, linkedUserType, accountHold: null, version: { increment: 1 } },
    });
  }

  /** Pause / resume the linked account's doctor access (conditional on the current state). */
  async setAppAccess(tx: Tx, id: string, by: string | null): Promise<boolean> {
    const n = await tx.vet.updateMany({
      where: { id, appAccessSuspendedAt: by === null ? { not: null } : null },
      data:
        by === null
          ? { appAccessSuspendedAt: null, appAccessSuspendedBy: null, version: { increment: 1 } }
          : {
              appAccessSuspendedAt: new Date(),
              appAccessSuspendedBy: by,
              version: { increment: 1 },
            },
    });
    return n.count === 1;
  }

  /** The vet linked to an account, locked (account events run inside the inbox transaction). */
  async byUserIdForUpdate(tx: Tx, userId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "vets" WHERE "userId" = ${userId}::uuid FOR UPDATE`;
    const id = rows[0]?.id;
    return id === undefined ? null : tx.vet.findUnique({ where: { id } });
  }

  async setAccountHold(tx: Tx, id: string, accountHold: string | null): Promise<void> {
    await tx.vet.update({ where: { id }, data: { accountHold, version: { increment: 1 } } });
  }

  /**
   * Deleted account (DPDP): drop the photo, bio and clinic address, unlink the account, and
   * keep name + registration (signed prescriptions and notes are legal records).
   */
  async anonymize(tx: Tx, id: string): Promise<void> {
    await tx.vet.update({
      where: { id },
      data: {
        userId: null,
        linkedUserType: null,
        accountHold: null,
        appAccessSuspendedAt: null,
        appAccessSuspendedBy: null,
        photoUrl: null,
        about: null,
        clinicAddress: null,
        renewalValidTill: null,
        renewalDocumentId: null,
        renewalRequestedAt: null,
        version: { increment: 1 },
      },
    });
    await tx.vetDocument.updateMany({ where: { vetId: id }, data: { isPublic: false } });
  }

  async setRenewal(
    tx: Tx,
    id: string,
    renewal: { validTill: Date; documentId: string } | null,
  ): Promise<void> {
    await tx.vet.update({
      where: { id },
      data:
        renewal === null
          ? { renewalValidTill: null, renewalDocumentId: null, renewalRequestedAt: null }
          : {
              renewalValidTill: renewal.validTill,
              renewalDocumentId: renewal.documentId,
              renewalRequestedAt: new Date(),
            },
    });
  }

  /**
   * A verified renewal becomes the registration (the vet sent it, staff checked it), once: the
   * row must still carry this renewal.
   */
  async applyRenewal(
    tx: Tx,
    id: string,
    renewal: { validTill: Date; documentId: string },
    by: string,
    vetUserId: string,
  ): Promise<boolean> {
    const n = await tx.vet.updateMany({
      where: { id, renewalValidTill: renewal.validTill, renewalDocumentId: renewal.documentId },
      data: {
        registrationValidTill: renewal.validTill,
        registrationUpdatedBy: vetUserId,
        registrationVerifiedAt: new Date(),
        registrationVerifiedBy: by,
        registrationReminderStage: 0,
        renewalValidTill: null,
        renewalDocumentId: null,
        renewalRequestedAt: null,
        version: { increment: 1 },
      },
    });
    return n.count === 1;
  }

  /** Linked ACTIVE / ON_LEAVE vets whose registration ends within 30 days (reminder job). */
  remindable(today: Date, until: Date) {
    return this.deps.db.vet.findMany({
      where: {
        status: { in: ['ACTIVE', 'ON_LEAVE'] },
        userId: { not: null },
        registrationValidTill: { gte: today, lte: until },
        registrationReminderStage: { lt: 3 },
      },
      select: {
        id: true,
        userId: true,
        linkedUserType: true,
        registrationValidTill: true,
        registrationReminderStage: true,
      },
      orderBy: { id: 'asc' },
      // More than 1000 due in one run: the rest go out on the next daily run (stage-based).
      take: 1000,
    });
  }

  /** Move the reminder stage forward only (a parallel run sends nothing twice). */
  async advanceReminder(tx: Tx, id: string, from: number, to: number): Promise<boolean> {
    const n = await tx.vet.updateMany({
      where: { id, registrationReminderStage: from },
      data: { registrationReminderStage: to },
    });
    return n.count === 1;
  }

  documents(vetId: string, onlyPublic: boolean) {
    return this.deps.db.vetDocument.findMany({
      where: { vetId, active: true, ...(onlyPublic ? { isPublic: true } : {}) },
      orderBy: [{ type: 'asc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  documentById(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).vetDocument.findUnique({ where: { id } });
  }

  createDocument(tx: Tx, data: Prisma.VetDocumentUncheckedCreateInput) {
    return tx.vetDocument.create({ data });
  }

  async createDocuments(tx: Tx, data: Prisma.VetDocumentUncheckedCreateInput[]): Promise<void> {
    if (data.length > 0) await tx.vetDocument.createMany({ data });
  }

  async updateDocument(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.VetDocumentUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const n = await tx.vetDocument.updateMany({
      where: { id, version, active: true },
      data: { ...data, version: { increment: 1 } },
    });
    return n.count === 1;
  }
}
