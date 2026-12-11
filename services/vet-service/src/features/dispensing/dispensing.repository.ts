import type { SlaRow } from '@farmx/common/metrics';
import { type Tx, prismaErrorCode } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import type { DispenseExceptionType, DispenseStatus } from './dispensing.types.js';

export type DispenseRow = Awaited<ReturnType<DispensingRepository['byCheckoutRef']>>[number];

/** `vet_rx_dispenses`, reversals, exceptions, substitutions. */
export class DispensingRepository {
  constructor(private readonly deps: { db: Database }) {}

  /** D-76 #74: dispense exceptions (entered = raised, decided = resolved by a person). */
  exceptionSlaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    return this.deps.db.$queryRaw<SlaRow[]>`
      SELECT "createdAt" AS "enteredAt", "resolvedAt" AS "decidedAt" FROM "vet_rx_dispense_exceptions"
      WHERE "resolvedAt" IS NULL OR ("createdAt" >= ${gte} AND "createdAt" < ${lt})`;
  }

  byCheckoutRef(checkoutRef: string, tx?: Tx) {
    return (tx ?? this.deps.db).rxDispense.findMany({
      where: { checkoutRef },
      orderBy: { id: 'asc' },
    });
  }

  /** The dispense rows of one checkout under FOR UPDATE (commit / release / reverse). */
  async lockByCheckoutRef(tx: Tx, checkoutRef: string) {
    await tx.$queryRaw`SELECT "id" FROM "vet_rx_dispenses" WHERE "checkoutRef" = ${checkoutRef}::uuid ORDER BY "id" FOR UPDATE`;
    return this.byCheckoutRef(checkoutRef, tx);
  }

  /** Per Rx item: net dispensed (committed − reversed) and reserved, optionally one cycle only. */
  async totals(tx: Tx | undefined, rxItemIds: readonly string[], cycleNo?: number | null) {
    if (rxItemIds.length === 0) return new Map<string, { dispensed: number; reserved: number }>();
    const rows = await (tx ?? this.deps.db).rxDispense.groupBy({
      by: ['rxItemId', 'status'],
      where: {
        rxItemId: { in: [...rxItemIds] },
        status: { in: ['RESERVED', 'COMMITTED', 'REVERSED'] },
        ...(cycleNo === undefined ? {} : { cycleNo }),
      },
      _sum: { qty: true, reversedQty: true },
    });
    const out = new Map<string, { dispensed: number; reserved: number }>();
    for (const r of rows) {
      const t = out.get(r.rxItemId) ?? { dispensed: 0, reserved: 0 };
      const qty = Number(r._sum.qty ?? 0);
      if (r.status === 'RESERVED') t.reserved += qty;
      else t.dispensed += qty - Number(r._sum.reversedQty ?? 0);
      out.set(r.rxItemId, t);
    }
    return out;
  }

  createMany(tx: Tx, rows: Prisma.RxDispenseCreateManyInput[]) {
    return tx.rxDispense.createMany({ data: rows });
  }

  async transition(
    tx: Tx,
    id: string,
    from: DispenseStatus,
    to: DispenseStatus,
    reason: string | null,
  ) {
    try {
      return await tx.rxDispense.update({
        where: { id, status: from },
        data: { status: to, prevStatus: from, statusReason: reason },
      });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') return null;
      throw err;
    }
  }

  /** One reversal per (return, dispense): false = already counted (#37). */
  async addReversal(tx: Tx, returnId: string, dispenseId: string, qty: string): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO "vet_rx_dispense_reversals" ("id", "returnId", "dispenseId", "qty")
      VALUES (gen_random_uuid(), ${returnId}, ${dispenseId}::uuid, ${qty}::numeric)
      ON CONFLICT ("returnId", "dispenseId") DO NOTHING`;
    return n === 1;
  }

  /** Apply a reversal: reversedQty += applied; REVERSED when it reaches qty (#36). */
  async applyReversal(tx: Tx, id: string, applied: string) {
    return tx.$executeRaw`
      UPDATE "vet_rx_dispenses"
      SET "reversedQty" = "reversedQty" + ${applied}::numeric,
          "prevStatus" = CASE WHEN "reversedQty" + ${applied}::numeric = "qty" THEN "status" ELSE "prevStatus" END,
          "status" = CASE WHEN "reversedQty" + ${applied}::numeric = "qty" THEN 'REVERSED'::"DispenseStatus" ELSE "status" END,
          "updatedAt" = now()
      WHERE "id" = ${id}::uuid AND "status" = 'COMMITTED'`;
  }

  addException(
    tx: Tx,
    e: {
      type: DispenseExceptionType;
      rxId: string;
      rxItemId?: string | null;
      dispenseId?: string | null;
      checkoutRef?: string | null;
      qty?: string | null;
      note: string;
    },
  ) {
    return tx.rxDispenseException.create({
      data: {
        ...e,
        ...(e.type === 'OVER_REVERSAL'
          ? {}
          : { refundStatus: 'PENDING' as const, refundNextAt: new Date() }),
      },
    });
  }

  /** Exceptions whose order line still has to be refunded (job, oldest first). */
  duePendingRefunds(now: Date, take: number) {
    return this.deps.db.rxDispenseException.findMany({
      where: { refundStatus: 'PENDING', refundNextAt: { lte: now }, resolvedAt: null },
      orderBy: { refundNextAt: 'asc' },
      take,
    });
  }

  dispenseById(id: string) {
    return this.deps.db.rxDispense.findUnique({ where: { id } });
  }

  /** PENDING → REQUESTED: the refund was accepted by order-service; the exception is closed. */
  refundRequested(id: string) {
    return this.deps.db.rxDispenseException.updateMany({
      where: { id, refundStatus: 'PENDING' },
      data: {
        refundStatus: 'REQUESTED',
        refundError: null,
        resolvedAt: new Date(),
        resolution: 'AUTO_REFUND: order line refunded',
      },
    });
  }

  /** Retry later, or hand it to the admin queue (MANUAL). */
  refundFailed(id: string, e: { manual: boolean; nextAt: Date | null; error: string }) {
    return this.deps.db.rxDispenseException.updateMany({
      where: { id, refundStatus: 'PENDING' },
      data: {
        refundAttempts: { increment: 1 },
        refundError: e.error.slice(0, 300),
        ...(e.manual ? { refundStatus: 'MANUAL', refundNextAt: null } : { refundNextAt: e.nextAt }),
      },
    });
  }

  exceptions(q: { open?: boolean; cursor?: string; take: number }) {
    return this.deps.db.rxDispenseException.findMany({
      where: {
        ...(q.open === undefined
          ? {}
          : q.open
            ? { resolvedAt: null }
            : { resolvedAt: { not: null } }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  async resolveException(id: string, by: string, resolution: string): Promise<boolean> {
    const n = await this.deps.db.rxDispenseException.updateMany({
      where: { id, resolvedAt: null },
      data: { resolvedAt: new Date(), resolvedBy: by, resolution },
    });
    return n.count === 1;
  }

  addSubstitutions(rows: Prisma.RxSubstitutionCreateManyInput[]) {
    return rows.length === 0
      ? Promise.resolve({ count: 0 })
      : this.deps.db.rxSubstitution.createMany({ data: rows });
  }

  substitutions(q: { rxId?: string; cursor?: string; take: number }) {
    return this.deps.db.rxSubstitution.findMany({
      where: {
        ...(q.rxId === undefined ? {} : { rxId: q.rxId }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  /** RESERVED rows past their TTL (sweep), oldest first, distinct checkouts. */
  async expiredReservations(now: Date, take: number) {
    const rows = await this.deps.db.rxDispense.findMany({
      where: { status: 'RESERVED', expiresAt: { lte: now } },
      select: { checkoutRef: true, expiresAt: true },
      orderBy: { expiresAt: 'asc' },
      take: take * 5,
    });
    const seen = new Map<string, Date>();
    for (const r of rows) if (!seen.has(r.checkoutRef)) seen.set(r.checkoutRef, r.expiresAt);
    return [...seen].slice(0, take).map(([checkoutRef, expiresAt]) => ({ checkoutRef, expiresAt }));
  }

  /** Rx ids with an open reservation (the expiry job skips them, #27). */
  async rxWithReservations(rxIds: readonly string[]) {
    if (rxIds.length === 0) return new Set<string>();
    const rows = await this.deps.db.rxDispense.findMany({
      where: { rxId: { in: [...rxIds] }, status: 'RESERVED' },
      select: { rxId: true },
      distinct: ['rxId'],
    });
    return new Set(rows.map((r) => r.rxId));
  }
}
