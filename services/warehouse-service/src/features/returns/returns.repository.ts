import { ConflictError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';

export type WmsReturnRow = Prisma.WmsReturnGetPayload<object>;
export type WmsReturnUpdate = Prisma.WmsReturnUncheckedUpdateInput;

/** Postgres lock_not_available, anywhere in the Prisma → adapter → pg error chain. */
const lockBusy = (error: unknown): boolean => {
  let e: unknown = error;
  for (let i = 0; i < 5 && e !== null && typeof e === 'object'; i += 1) {
    const x = e as { code?: unknown; originalCode?: unknown; cause?: unknown; meta?: { driverAdapterError?: unknown } };
    if (x.code === '55P03' || x.originalCode === '55P03') return true;
    e = x.meta?.driverAdapterError ?? x.cause;
  }
  return false;
};

/** Only place that touches `warehouse_returns`; every change runs under `lock` (FOR UPDATE). */
export class WmsReturnsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** Insert once per source (`ret:<order return>` · `rto:<shipment>`); null when it exists. */
  async create(tx: Tx, data: Prisma.WmsReturnUncheckedCreateInput): Promise<WmsReturnRow | null> {
    const rows = await tx.wmsReturn.createManyAndReturn({ data: [data], skipDuplicates: true });
    return rows[0] ?? null;
  }

  /**
   * Staff edits lock with NOWAIT: a second editor of the same return gets 409 BUSY at once instead
   * of holding a pool connection while the first one (which reads through the pool) finishes.
   */
  async lock(tx: Tx, id: string): Promise<WmsReturnRow | null> {
    try {
      await tx.$queryRaw`SELECT 1 FROM "warehouse_returns" WHERE "id" = ${id}::uuid FOR UPDATE NOWAIT`;
    } catch (error) {
      if (lockBusy(error))
        throw new ConflictError('Someone else is changing this return; reload and retry', {
          details: { reason: 'BUSY' },
        });
      throw error;
    }
    return tx.wmsReturn.findUnique({ where: { id } });
  }

  find(id: string, tx?: Tx): Promise<WmsReturnRow | null> {
    return (tx ?? this.db).wmsReturn.findUnique({ where: { id } });
  }

  list(
    scope: WarehouseScope,
    q: { warehouseId?: string; status?: string; type?: string; q?: string; cursor?: string; limit: number },
  ): Promise<WmsReturnRow[]> {
    const status = q.status?.split(',') as WmsReturnRow['status'][] | undefined;
    return this.db.wmsReturn.findMany({
      where: {
        ...(q.warehouseId !== undefined
          ? { warehouseId: q.warehouseId }
          : scope === 'ALL'
            ? {}
            : { warehouseId: { in: [...scope] } }),
        ...(status === undefined ? {} : { status: { in: status } }),
        ...(q.type === undefined ? {} : { type: q.type }),
        ...(q.q === undefined
          ? {}
          : {
              OR: [
                { returnNo: q.q.toUpperCase() },
                { orderReturnNo: q.q.toUpperCase() },
                { shipmentNo: q.q.toUpperCase() },
              ],
            }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(q.cursor === undefined ? {} : { cursor: { id: q.cursor }, skip: 1 }),
      take: q.limit + 1,
    });
  }

  update(tx: Tx, id: string, data: WmsReturnUpdate): Promise<WmsReturnRow> {
    return tx.wmsReturn.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }
}
