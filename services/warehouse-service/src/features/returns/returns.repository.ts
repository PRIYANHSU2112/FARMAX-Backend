import { ConflictError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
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

  /** Insert once per source (`ret:<order return>` · `rto:<shipment>` · `found:<case>:<n>`); null when it exists. */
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

  /** D-84: units already back per lot, from the other returns of the same shipment. */
  async unitsBack(
    tx: Tx,
    r: Pick<WmsReturnRow, 'id' | 'orderId' | 'shipmentId'>,
  ): Promise<Map<string, number>> {
    const rows = await tx.wmsReturn.findMany({
      where: { orderId: r.orderId, shipmentId: r.shipmentId, id: { not: r.id } },
      select: { units: true },
    });
    const back = new Map<string, number>();
    for (const u of rows.flatMap((x) => x.units as { allocationId?: string; qty: number }[]))
      if (u.allocationId !== undefined) back.set(u.allocationId, (back.get(u.allocationId) ?? 0) + u.qty);
    return back;
  }

  find(id: string, tx?: Tx): Promise<WmsReturnRow | null> {
    return (tx ?? this.db).wmsReturn.findUnique({ where: { id } });
  }

  list(
    scope: WarehouseScope,
    q: {
      warehouseId?: string;
      status?: string;
      type?: string;
      q?: string;
      cursor?: string;
      limit: number;
      /** D-78 C51 */
      from?: Date;
      to?: Date;
      shipmentIds?: readonly string[];
    },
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
        ...(q.from === undefined && q.to === undefined
          ? {}
          : { createdAt: { ...(q.from === undefined ? {} : { gte: q.from }), ...(q.to === undefined ? {} : { lt: q.to }) } }),
        ...(q.shipmentIds === undefined ? {} : { shipmentId: { in: [...q.shipmentIds] } }),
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

  /** D-78 C51: why each RTO came back (the failed delivery's reason) and the value of the returned lines. */
  async facts(rows: readonly { id: string; shipmentId: string; orderId: string }[]) {
    if (rows.length === 0) return new Map<string, { reason: string | null; valuePaise: number }>();
    const r = await this.db.$queryRaw<{ id: string; reason: string | null; valuePaise: number }[]>`
      SELECT x."id"::text AS id, CASE WHEN x."type" = 'RTO' THEN s."failedReason" END AS reason,
        COALESCE((SELECT sum(round(ol."unitPrice" * 100) * (l->>'qty')::int)
          FROM jsonb_array_elements(x."lines") l
          JOIN "warehouse_order_lines" ol ON ol."orderId" = x."orderId" AND ol."lineNo" = (l->>'orderLineNo')::int), 0)::float8 AS "valuePaise"
      FROM "warehouse_returns" x LEFT JOIN "warehouse_shipments" s ON s."id" = x."shipmentId"
      WHERE x."id" = ANY(${rows.map((x) => x.id)}::uuid[])`;
    return new Map(r.map((x) => [x.id, { reason: x.reason, valuePaise: Math.round(x.valuePaise) }]));
  }

  /** D-78 C51: shipments whose failed-delivery reason matches. shortcut: 500 newest; enough for a filter chip. */
  async shipmentsWithReason(reason: string) {
    const r = await this.db.$queryRaw<{ id: string }[]>`
      SELECT s."id"::text AS id FROM "warehouse_shipments" s
      WHERE s."failedReason" ILIKE ${'%' + reason + '%'} ORDER BY s."createdAt" DESC LIMIT 500`;
    return r.map((x) => x.id);
  }

  /** D-78 N18 / N19: returns created in [from, to) of the scope, with the facts the dashboard needs. */
  periodRows(scope: WarehouseScope, warehouseId: string | undefined, from: Date, to: Date) {
    return this.db.wmsReturn.findMany({
      where: {
        ...(warehouseId !== undefined ? { warehouseId } : scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } }),
        createdAt: { gte: from, lt: to },
        // D-84: found units belong to a delivery already counted as short or returned.
        type: { not: 'FOUND' },
      },
      select: { id: true, type: true, status: true, reasonCode: true, shipmentId: true, orderId: true, lines: true, units: true, createdAt: true, closedAt: true },
      take: 20_000,
    });
  }

  /** D-78 N19: shipments delivered in [from, to) (return-rate base). */
  async delivered(scope: WarehouseScope, warehouseId: string | undefined, from: Date, to: Date) {
    const [r] = await this.db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM "warehouse_shipments" s WHERE s."deliveredAt" >= ${from} AND s."deliveredAt" < ${to}
        ${warehouseId !== undefined ? Prisma.sql`AND s."warehouseId" = ${warehouseId}::uuid` : scope === 'ALL' ? Prisma.empty : Prisma.sql`AND s."warehouseId" = ANY(${[...scope]}::uuid[])`}`;
    return r?.n ?? 0;
  }
}
