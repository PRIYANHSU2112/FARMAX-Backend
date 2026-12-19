import { type Tx, cursorArgs, toPage } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Paginated } from '@farmx/common/types';
import type { Cradle } from '@fastify/awilix';

import type { CnrListQuery, CnrStatus, ReturnListQuery, ReturnStatus } from './returns.types.js';

const WITH_LINES = { lines: { orderBy: { orderLineNo: 'asc' } } } as const;
const NEWEST = [{ createdAt: 'desc' }, { id: 'desc' }] as const;

export type ReturnRow = Prisma.OrderReturnGetPayload<{ include: typeof WITH_LINES }>;
export type CnrRow = Prisma.CreditNoteRequestGetPayload<object>;

const dayRange = (from?: string, to?: string) =>
  from === undefined && to === undefined
    ? {}
    : {
        createdAt: {
          ...(from === undefined ? {} : { gte: new Date(`${from}T00:00:00+05:30`) }),
          ...(to === undefined
            ? {}
            : { lt: new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 86_400_000) }),
        },
      };

/**
 * Only place that touches `order_returns`, `order_return_lines` and `order_credit_note_requests`.
 * Every change runs under `lock…` (SELECT … FOR UPDATE), so one transition wins per row.
 */
export class ReturnsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** RET-yy-nnnnnnn / CNR-yy-nnnnnnn from the shared yearly counter (committed with the row). */
  async nextNo(tx: Tx, kind: 'RET' | 'CNR', now = new Date()): Promise<string> {
    const yy = now.getUTCFullYear() % 100;
    const rows = await tx.$queryRaw<{ last: number }[]>`
      INSERT INTO "order_sequences" ("kind", "year", "last") VALUES (${kind}, ${yy}, 1)
      ON CONFLICT ("kind", "year") DO UPDATE SET "last" = "order_sequences"."last" + 1
      RETURNING "last"`;
    return `${kind}-${String(yy).padStart(2, '0')}-${String(rows[0]?.last ?? 1).padStart(7, '0')}`;
  }

  // ── Returns ──

  async createReturn(
    tx: Tx,
    data: Prisma.OrderReturnUncheckedCreateInput,
    lines: Omit<Prisma.OrderReturnLineUncheckedCreateInput, 'returnId'>[],
  ): Promise<void> {
    await tx.orderReturn.create({ data: { ...data, lines: { createMany: { data: lines } } } });
  }

  async lockReturn(tx: Tx, id: string): Promise<ReturnRow | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "order_returns" WHERE "id" = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) return null;
    return tx.orderReturn.findUnique({ where: { id }, include: WITH_LINES });
  }

  async lockReturnByExpect(tx: Tx, expectId: string): Promise<ReturnRow | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "order_returns" WHERE "expectId" = ${expectId}::uuid FOR UPDATE`;
    const id = rows[0]?.id;
    return id === undefined
      ? null
      : tx.orderReturn.findUnique({ where: { id }, include: WITH_LINES });
  }

  async returnIdByKey(tx: Tx, idemKey: string): Promise<string | null> {
    const row = await tx.orderReturn.findUnique({ where: { idemKey }, select: { id: true } });
    return row?.id ?? null;
  }

  /** Warehouse snapshot; only a status change bumps the version (staff edits stay valid). */
  async applySnapshot(
    tx: Tx,
    id: string,
    s: { whVersion: number; whStatus: string; expectId: string; status: ReturnStatus | undefined },
  ): Promise<void> {
    await tx.orderReturn.update({
      where: { id },
      data: {
        whVersion: s.whVersion,
        whStatus: s.whStatus,
        expectId: s.expectId,
        ...(s.status === undefined ? {} : { status: s.status, version: { increment: 1 } }),
      },
      select: { id: true },
    });
  }

  findReturn(id: string): Promise<ReturnRow | null> {
    return this.db.orderReturn.findUnique({ where: { id }, include: WITH_LINES });
  }

  async listReturns(q: ReturnListQuery): Promise<Paginated<ReturnRow>> {
    const rows = await this.db.orderReturn.findMany({
      where: {
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.type === undefined ? {} : { type: q.type }),
        ...(q.orderId === undefined ? {} : { orderId: q.orderId }),
        ...(q.q === undefined
          ? {}
          : { OR: [{ returnNo: q.q.toUpperCase() }, { orderNo: q.q.toUpperCase() }] }),
        ...dayRange(q.from, q.to),
      },
      orderBy: [...NEWEST],
      include: WITH_LINES,
      ...cursorArgs(q),
    });
    return toPage(rows, q.limit);
  }

  /** Units of a shipment already in other live returns, per order line. */
  async returnedQty(tx: Tx, shipmentId: string): Promise<Map<number, number>> {
    const rows = await tx.$queryRaw<{ orderLineNo: number; qty: bigint }[]>`
      SELECT l."orderLineNo", SUM(l."qty")::bigint AS "qty"
      FROM "order_return_lines" l JOIN "order_returns" r ON r."id" = l."returnId"
      WHERE r."shipmentId" = ${shipmentId}::uuid AND r."status" NOT IN ('REJECTED', 'CANCELLED')
      GROUP BY l."orderLineNo"`;
    return new Map(rows.map((r) => [r.orderLineNo, Number(r.qty)]));
  }

  async updateReturn(
    tx: Tx,
    id: string,
    data: Prisma.OrderReturnUncheckedUpdateInput,
  ): Promise<void> {
    await tx.orderReturn.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: { id: true },
    });
  }

  async setLineQty(
    tx: Tx,
    returnId: string,
    orderLineNo: number,
    receivedQty: number,
    acceptedQty: number,
  ): Promise<void> {
    await tx.orderReturnLine.updateMany({
      where: { returnId, orderLineNo },
      data: { receivedQty, acceptedQty },
    });
  }

  async returnCounts(): Promise<{ status: string; type: string; count: number }[]> {
    const rows = await this.db.orderReturn.groupBy({
      by: ['status', 'type'],
      _count: { _all: true },
    });
    return rows.map((r) => ({ status: r.status, type: r.type, count: r._count._all }));
  }

  // ── Credit-note requests ──

  async createCnr(tx: Tx, data: Prisma.CreditNoteRequestUncheckedCreateInput): Promise<void> {
    await tx.creditNoteRequest.create({ data, select: { id: true } });
  }

  async cnrIdByKey(tx: Tx, idemKey: string): Promise<string | null> {
    const row = await tx.creditNoteRequest.findUnique({ where: { idemKey }, select: { id: true } });
    return row?.id ?? null;
  }

  async lockCnr(tx: Tx, id: string): Promise<CnrRow | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "order_credit_note_requests" WHERE "id" = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) return null;
    return tx.creditNoteRequest.findUnique({ where: { id } });
  }

  findCnr(id: string): Promise<CnrRow | null> {
    return this.db.creditNoteRequest.findUnique({ where: { id } });
  }

  async listCnr(q: CnrListQuery): Promise<Paginated<CnrRow>> {
    const rows = await this.db.creditNoteRequest.findMany({
      where: {
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.orderId === undefined ? {} : { orderId: q.orderId }),
        ...(q.returnId === undefined ? {} : { returnId: q.returnId }),
        ...(q.q === undefined
          ? {}
          : { OR: [{ requestNo: q.q.toUpperCase() }, { orderNo: q.q.toUpperCase() }] }),
        ...dayRange(q.from, q.to),
      },
      orderBy: [...NEWEST],
      ...cursorArgs(q),
    });
    return toPage(rows, q.limit);
  }

  async updateCnr(
    tx: Tx,
    id: string,
    data: Prisma.CreditNoteRequestUncheckedUpdateInput,
  ): Promise<void> {
    await tx.creditNoteRequest.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: { id: true },
    });
  }

  /** D-80 P8: the order already has a failed-delivery charge on another request (one per order). */
  async chargedElsewhere(
    tx: Tx,
    orderId: string,
    exceptId: string | null,
    statuses: readonly CnrStatus[],
  ): Promise<boolean> {
    const n = await tx.creditNoteRequest.count({
      where: {
        orderId,
        chargePaise: { gt: 0 },
        status: { in: [...statuses] },
        ...(exceptId === null ? {} : { id: { not: exceptId } }),
      },
    });
    return n > 0;
  }

  async cnrCounts(): Promise<{ status: string; count: number }[]> {
    const rows = await this.db.creditNoteRequest.groupBy({
      by: ['status'],
      _count: { _all: true },
    });
    return rows.map((r) => ({ status: r.status, count: r._count._all }));
  }
}
