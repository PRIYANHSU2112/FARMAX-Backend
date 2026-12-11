import type { SlaRow } from '@farmx/common/metrics';
import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import type { ApplicationStatus } from './applications.types.js';

/** `vet_applications`. */
export class ApplicationsRepository {
  constructor(private readonly deps: { db: Database }) {}

  /** D-76 #74: vet applications (entered = submitted, decided = approved or rejected). */
  slaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    return this.deps.db.$queryRaw<SlaRow[]>`
      SELECT "createdAt" AS "enteredAt", "decidedAt" FROM "vet_applications"
      WHERE "status" = 'SUBMITTED' OR ("createdAt" >= ${gte} AND "createdAt" < ${lt})`;
  }

  byId(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).vetApplication.findUnique({ where: { id } });
  }

  mine(applicantUserId: string) {
    return this.deps.db.vetApplication.findMany({
      where: { applicantUserId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
  }

  list(q: { status?: ApplicationStatus; cursor?: string; take: number }) {
    return this.deps.db.vetApplication.findMany({
      where: q.status === undefined ? {} : { status: q.status },
      orderBy: { id: 'desc' },
      take: q.take,
      ...(q.cursor === undefined ? {} : { cursor: { id: q.cursor }, skip: 1 }),
    });
  }

  create(tx: Tx, data: Prisma.VetApplicationUncheckedCreateInput) {
    return tx.vetApplication.create({ data });
  }

  /** SUBMITTED → APPROVED | REJECTED, once (conditional update; the trigger is the backstop). */
  async decide(
    tx: Tx,
    id: string,
    to: 'APPROVED' | 'REJECTED',
    by: string,
    extra: { rejectReason?: string },
  ): Promise<boolean> {
    const n = await tx.vetApplication.updateMany({
      where: { id, status: 'SUBMITTED' },
      data: {
        status: to,
        decidedBy: by,
        decidedAt: new Date(),
        rejectReason: extra.rejectReason ?? null,
        version: { increment: 1 },
      },
    });
    return n.count === 1;
  }

  /** The vet created by an approval (status unchanged, so the transition trigger skips). */
  async setVetId(tx: Tx, id: string, vetId: string): Promise<void> {
    await tx.vetApplication.update({ where: { id }, data: { vetId } });
  }
}
