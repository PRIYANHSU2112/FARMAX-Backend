import type { SlaRow } from '@farmx/common/metrics';
import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage, withPrismaErrors } from '@farmx/database';
import type { AdAdjustmentKind, AdAdjustmentStatus, Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

const ADJUSTMENT = {
  id: true,
  adjustmentNo: true,
  advertiserId: true,
  kind: true,
  bookingId: true,
  amountPaise: true,
  taxPaise: true,
  target: true,
  days: true,
  reason: true,
  source: true,
  status: true,
  requestedBy: true,
  decidedBy: true,
  decidedAt: true,
  decisionNote: true,
  utr: true,
  paidBy: true,
  paidAt: true,
  cancelledBy: true,
  cancelledAt: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type AdjustmentRow = Prisma.AdAdjustmentGetPayload<{ select: typeof ADJUSTMENT }>;

export interface AdjustmentListQuery {
  status?: AdAdjustmentStatus;
  kind?: AdAdjustmentKind;
  advertiserId?: string;
  bookingId?: string;
  cursor?: string;
  limit: number;
}

/** ad_adjustments: money requests (two people each). */
export class AdjustmentsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-76 #74: ad credits and refunds (entered = raised, decided = approved or rejected). */
  slaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<SlaRow[]>`
      SELECT "createdAt" AS "enteredAt", "decidedAt" FROM "ad_adjustments"
      WHERE "status" = 'PENDING_APPROVAL' OR ("createdAt" >= ${gte} AND "createdAt" < ${lt})`,
    );
  }

  /** ADJ-26-0041: year of the request + the adjustment sequence. */
  async nextNumber(tx: Tx): Promise<number> {
    const rows = await tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('ad_adjustment_no_seq') AS "n"`;
    return Number(rows[0]?.n ?? 0n);
  }

  create(tx: Tx, data: Prisma.AdAdjustmentUncheckedCreateInput): Promise<AdjustmentRow> {
    return tx.adAdjustment.create({ data, select: ADJUSTMENT });
  }

  find(id: string, tx: Tx | Cradle['db'] = this.db): Promise<AdjustmentRow | null> {
    return tx.adAdjustment.findUnique({ where: { id }, select: ADJUSTMENT });
  }

  async lock(tx: Tx, id: string): Promise<AdjustmentRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "ad_adjustments" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.find(id, tx);
  }

  update(
    tx: Tx,
    id: string,
    data: Prisma.AdAdjustmentUncheckedUpdateInput,
  ): Promise<AdjustmentRow> {
    return tx.adAdjustment.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: ADJUSTMENT,
    });
  }

  async list(query: AdjustmentListQuery): Promise<Paginated<AdjustmentRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.adAdjustment.findMany({
        where: {
          ...(query.status === undefined ? {} : { status: query.status }),
          ...(query.kind === undefined ? {} : { kind: query.kind }),
          ...(query.advertiserId === undefined ? {} : { advertiserId: query.advertiserId }),
          ...(query.bookingId === undefined ? {} : { bookingId: query.bookingId }),
        },
        select: ADJUSTMENT,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...cursorArgs(query),
      }),
    );
    return toPage(rows, query.limit);
  }

  /** Still moving money: waiting for approval, or an approved wallet refund not yet paid out. */
  /** The under-delivery credit still waiting on a booking (at most one in practice). */
  pendingUnderDelivery(tx: Tx, bookingId: string): Promise<AdjustmentRow | null> {
    return tx.adAdjustment.findFirst({
      where: { bookingId, kind: 'CREDIT', source: 'UNDER_DELIVERY', status: 'PENDING_APPROVAL' },
      select: ADJUSTMENT,
      orderBy: { createdAt: 'desc' },
    });
  }

  countOpen(tx: Tx, advertiserId: string): Promise<number> {
    return tx.adAdjustment.count({
      where: {
        advertiserId,
        OR: [{ status: 'PENDING_APPROVAL' }, { status: 'APPROVED', kind: 'WALLET_REFUND' }],
      },
    });
  }

  /** Under-delivery requests the system raised in [from, to) (index status, createdAt). */
  underDeliveryCount(from: Date, to: Date): Promise<number> {
    return withPrismaErrors(() =>
      this.db.adAdjustment.count({
        where: { source: 'UNDER_DELIVERY', createdAt: { gte: from, lt: to } },
      }),
    );
  }
}
