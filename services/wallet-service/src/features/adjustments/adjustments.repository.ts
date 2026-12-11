import type { SlaRow } from '@farmx/common/metrics';
import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type {
  AdjustmentListQuery,
  AdjustmentRow,
  AdjustmentLedger,
  AdjustmentStatus,
} from './adjustments.types.js';

/** Only place that touches `wallet_adjustments` (decided rows are final: DB trigger). */
export class AdjustmentsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-76 #74: wallet adjustments (entered = requested, decided = posted or rejected). */
  slaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<SlaRow[]>`
      SELECT "createdAt" AS "enteredAt", "decidedAt" FROM "wallet_adjustments"
      WHERE "status" = 'PENDING_APPROVAL' OR ("createdAt" >= ${gte} AND "createdAt" < ${lt})`,
    );
  }

  find(id: string): Promise<AdjustmentRow | null> {
    return withPrismaErrors(() => this.db.walletAdjustment.findUnique({ where: { id } }));
  }

  byKey(tx: Tx, requestedBy: string, idempotencyKey: string): Promise<AdjustmentRow | null> {
    return tx.walletAdjustment.findUnique({
      where: { requestedBy_idempotencyKey: { requestedBy, idempotencyKey } },
    });
  }

  insert(tx: Tx, data: Prisma.WalletAdjustmentUncheckedCreateInput): Promise<AdjustmentRow> {
    return tx.walletAdjustment.create({ data });
  }

  async lock(tx: Tx, id: string): Promise<AdjustmentRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "wallet_adjustments" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.walletAdjustment.findUnique({ where: { id } });
  }

  update(
    tx: Tx,
    id: string,
    data: Prisma.WalletAdjustmentUncheckedUpdateInput,
  ): Promise<AdjustmentRow> {
    return tx.walletAdjustment.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  /** Adjustments requested in a range per status and ledger. */
  async stats(createdAt: {
    gte: Date;
    lt: Date;
  }): Promise<{ status: AdjustmentStatus; ledger: AdjustmentLedger; count: number }[]> {
    const rows = await withPrismaErrors(() =>
      this.db.walletAdjustment.groupBy({
        by: ['status', 'ledger'],
        // All statuses, named, so the (status, createdAt) index serves the range.
        where: { status: { in: ['PENDING_APPROVAL', 'POSTED', 'REJECTED'] }, createdAt },
        _count: { _all: true },
      }),
    );
    return rows.map((r) => ({ status: r.status, ledger: r.ledger, count: r._count._all }));
  }

  async list(q: AdjustmentListQuery): Promise<Paginated<AdjustmentRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.walletAdjustment.findMany({
        where: {
          ...(q.status === undefined ? {} : { status: q.status }),
          ...(q.userId === undefined ? {} : { userId: q.userId }),
        },
        orderBy: { id: 'desc' },
        ...cursorArgs(q),
      }),
    );
    return toPage(rows, q.limit);
  }
}
