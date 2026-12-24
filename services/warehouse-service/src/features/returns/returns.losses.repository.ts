import type { Tx } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';
import { type InboxFilter, type InboxRow, inboxSql } from '../approvals/index.js';

export type LossCaseRow = Prisma.WmsLossCaseGetPayload<object>;

/** Only place that touches `warehouse_loss_cases`; every change runs under a row lock. */
export class LossCasesRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  async create(tx: Tx, data: Prisma.WmsLossCaseUncheckedCreateInput): Promise<void> {
    await tx.wmsLossCase.create({ data, select: { id: true } });
  }

  async lock(tx: Tx, where: { id: string } | { shipmentId: string }): Promise<LossCaseRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_loss_cases" WHERE ${
      'id' in where
        ? Prisma.sql`"id" = ${where.id}::uuid`
        : Prisma.sql`"shipmentId" = ${where.shipmentId}::uuid`
    } FOR UPDATE`;
    return tx.wmsLossCase.findUnique({ where });
  }

  find(id: string): Promise<LossCaseRow | null> {
    return this.db.wmsLossCase.findUnique({ where: { id } });
  }

  list(
    scope: WarehouseScope,
    q: { warehouseId?: string; status?: string; q?: string; cursor?: string; limit: number },
  ): Promise<LossCaseRow[]> {
    return this.db.wmsLossCase.findMany({
      where: {
        ...(q.warehouseId !== undefined
          ? { warehouseId: q.warehouseId }
          : scope === 'ALL'
            ? {}
            : { warehouseId: { in: [...scope] } }),
        ...(q.status === undefined ? {} : { status: { in: q.status.split(',') } }),
        ...(q.q === undefined
          ? {}
          : { OR: [{ caseNo: q.q.toUpperCase() }, { shipmentNo: q.q.toUpperCase() }] }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(q.cursor === undefined ? {} : { cursor: { id: q.cursor }, skip: 1 }),
      take: q.limit + 1,
    });
  }

  async update(tx: Tx, id: string, data: Prisma.WmsLossCaseUncheckedUpdateInput): Promise<void> {
    await tx.wmsLossCase.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: { id: true },
    });
  }

  /** D-78 N03: the caller's requests in the approvals inbox. */
  inboxRows(f: InboxFilter, take: number): Promise<InboxRow[]> {
    return this.db.$queryRaw<InboxRow[]>(
      inboxSql(
        Prisma.sql`SELECT 'LOSS_CASE'::text AS subject, c."id", c."caseNo" AS "refNo",
          ('Lost goods · ' || c."shipmentNo") AS title, c."submittedBy" AS "requestedBy", c."submittedAt" AS "requestedAt",
          (CASE c."status" WHEN 'CONFIRMED' THEN 'APPROVED' WHEN 'SUBMITTED' THEN 'PENDING' WHEN 'OPEN' THEN 'REJECTED' ELSE 'CANCELLED' END) AS status,
          c."decidedAt", c."warehouseId", ('returns/losses/' || c."id") AS "deepLink"
        FROM "warehouse_loss_cases" c WHERE c."submittedBy" IS NOT NULL`,
        f,
        take,
      ),
    );
  }
}
