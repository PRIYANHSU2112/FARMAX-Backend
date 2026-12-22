import type { SlaRow } from '@farmx/common/metrics';
import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import {
  type ApplicationSource,
  type ApplicationStatus,
  EDITABLE_STATUSES,
  type InviteStatus,
  OPEN_STATUSES,
} from './applications.types.js';

/** `vet_applications` + `vet_invites` (D-63 / D-81). */
export class ApplicationsRepository {
  constructor(private readonly deps: { db: Database }) {}

  /**
   * D-76 #74: entered = (last) submit; answered = approved, rejected or sent back for changes
   * (the applicant's turn). Drafts never count; a withdrawal ends the wait.
   */
  slaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    return this.deps.db.$queryRaw<SlaRow[]>`
      SELECT "submittedAt" AS "enteredAt",
             CASE WHEN "status" IN ('SUBMITTED', 'UNDER_REVIEW') THEN NULL
                  ELSE COALESCE("decidedAt", "changesRequestedAt", "withdrawnAt") END AS "decidedAt"
      FROM "vet_applications"
      WHERE "submittedAt" IS NOT NULL
        AND ("status" IN ('SUBMITTED', 'UNDER_REVIEW')
             OR ("submittedAt" >= ${gte} AND "submittedAt" < ${lt}))`;
  }

  byId(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).vetApplication.findUnique({ where: { id } });
  }

  /** The applicant's newest application (any status). */
  latestOf(applicantUserId: string, tx?: Tx) {
    return (tx ?? this.deps.db).vetApplication.findFirst({
      where: { applicantUserId },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Row lock for document edits (serializes parallel uploads of one applicant). */
  async lockForUpdate(tx: Tx, id: string): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM "vet_applications" WHERE "id" = ${id}::uuid FOR UPDATE`;
  }

  mine(applicantUserId: string) {
    return this.deps.db.vetApplication.findMany({
      where: { applicantUserId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
  }

  /** Staff list: never drafts (not submitted yet). */
  list(q: {
    status?: ApplicationStatus;
    source?: ApplicationSource;
    cursor?: string;
    take: number;
  }) {
    return this.deps.db.vetApplication.findMany({
      where: {
        ...(q.status === undefined ? { status: { not: 'DRAFT' } } : { status: q.status }),
        ...(q.source === undefined ? {} : { source: q.source }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
      ...(q.cursor === undefined ? {} : { cursor: { id: q.cursor }, skip: 1 }),
    });
  }

  create(tx: Tx, data: Prisma.VetApplicationUncheckedCreateInput) {
    return tx.vetApplication.create({ data });
  }

  /** Applicant edit of a DRAFT / NEEDS_CHANGES row at the version they read. */
  async updateDraft(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.VetApplicationUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const n = await tx.vetApplication.updateMany({
      where: { id, version, status: { in: [...EDITABLE_STATUSES] } },
      data: { ...data, version: { increment: 1 } },
    });
    return n.count === 1;
  }

  /** Documents change under the row lock; the form version is not bumped. */
  async setDocuments(tx: Tx, id: string, documents: object[]): Promise<void> {
    await tx.vetApplication.update({ where: { id }, data: { documents } });
  }

  /** `from` → `to`, once (conditional update; the transition trigger is the backstop). */
  async move(
    tx: Tx,
    id: string,
    from: readonly ApplicationStatus[],
    to: ApplicationStatus,
    data: Prisma.VetApplicationUncheckedUpdateManyInput = {},
  ): Promise<boolean> {
    const n = await tx.vetApplication.updateMany({
      where: { id, status: { in: [...from] } },
      data: { ...data, status: to, version: { increment: 1 } },
    });
    return n.count === 1;
  }

  /** Another reviewer takes over a claimed application (status unchanged). */
  async takeOver(tx: Tx, id: string, from: string, to: string): Promise<boolean> {
    const n = await tx.vetApplication.updateMany({
      where: { id, status: 'UNDER_REVIEW', reviewerId: from },
      data: { reviewerId: to, claimedAt: new Date(), version: { increment: 1 } },
    });
    return n.count === 1;
  }

  /** The vet created by an approval (status unchanged, so the transition trigger skips). */
  /**
   * D-81 account deleted: open applications are withdrawn and every application of the user loses
   * its contact data and files (name, registration and decisions stay as the record).
   */
  async redactApplicant(tx: Tx, applicantUserId: string, now: Date) {
    const rows = await tx.vetApplication.findMany({
      where: { applicantUserId },
      select: { id: true, status: true },
    });
    await tx.vetApplication.updateMany({
      where: { applicantUserId, status: { in: [...OPEN_STATUSES] } },
      data: { status: 'WITHDRAWN', withdrawnAt: now, version: { increment: 1 } },
    });
    await tx.vetApplication.updateMany({
      where: { applicantUserId },
      data: {
        phone: '',
        email: null,
        photoUrl: null,
        about: null,
        clinicAddress: null,
        documents: [],
      },
    });
    return rows;
  }

  async setVetId(tx: Tx, id: string, vetId: string): Promise<void> {
    await tx.vetApplication.update({ where: { id }, data: { vetId } });
  }

  // ── invites ──

  inviteById(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).vetInvite.findUnique({ where: { id } });
  }

  /** The live invite of a phone (accepting it is checked again in the transaction). */
  pendingInviteForPhone(phone: string, now: Date) {
    return this.deps.db.vetInvite.findFirst({
      where: { phone, status: 'PENDING', expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
    });
  }

  listInvites(q: { vetId?: string; status?: InviteStatus; cursor?: string; take: number }) {
    return this.deps.db.vetInvite.findMany({
      where: {
        ...(q.vetId === undefined ? {} : { vetId: q.vetId }),
        ...(q.status === undefined ? {} : { status: q.status }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
      ...(q.cursor === undefined ? {} : { cursor: { id: q.cursor }, skip: 1 }),
    });
  }

  createInvite(tx: Tx, data: Prisma.VetInviteUncheckedCreateInput) {
    return tx.vetInvite.create({ data });
  }

  /** PENDING invites of this phone / vet past their expiry → EXPIRED (frees the partial uniques). */
  async expireStale(tx: Tx, q: { phone: string; vetId: string }, now: Date): Promise<void> {
    await tx.vetInvite.updateMany({
      where: {
        status: 'PENDING',
        expiresAt: { lte: now },
        OR: [{ phone: q.phone }, { vetId: q.vetId }],
      },
      data: { status: 'EXPIRED', version: { increment: 1 } },
    });
  }

  /** PENDING → ACCEPTED | REVOKED, once. */
  async closeInvite(
    tx: Tx,
    id: string,
    to: 'ACCEPTED' | 'REVOKED',
    by: string,
    now: Date,
  ): Promise<boolean> {
    const n = await tx.vetInvite.updateMany({
      where: { id, status: 'PENDING', ...(to === 'ACCEPTED' ? { expiresAt: { gt: now } } : {}) },
      data:
        to === 'ACCEPTED'
          ? { status: to, acceptedBy: by, acceptedAt: now, version: { increment: 1 } }
          : { status: to, revokedBy: by, revokedAt: now, version: { increment: 1 } },
    });
    return n.count === 1;
  }

  /** Send again: one more send (under the cap) and a fresh expiry. */
  async resendInvite(tx: Tx, id: string, maxSends: number, expiresAt: Date): Promise<boolean> {
    const n = await tx.vetInvite.updateMany({
      where: { id, status: 'PENDING', sentCount: { lt: maxSends } },
      data: {
        sentCount: { increment: 1 },
        lastSentAt: new Date(),
        expiresAt,
        version: { increment: 1 },
      },
    });
    return n.count === 1;
  }
}
