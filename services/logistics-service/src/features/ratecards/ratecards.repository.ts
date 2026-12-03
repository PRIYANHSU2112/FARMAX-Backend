import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

export type RateCardRow = Prisma.LgxRateCardGetPayload<object>;

/** `logistics_rate_cards`. ACTIVE cards of one scope never overlap (EXCLUDE constraint, SQL). */
export class RateCardsRepository {
  constructor(private readonly deps: { db: Database }) {}

  list(where: Prisma.LgxRateCardWhereInput, cursor: string | undefined, take: number) {
    return this.deps.db.lgxRateCard.findMany({
      where,
      orderBy: { id: 'desc' },
      take,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
  }

  find(id: string): Promise<RateCardRow | null> {
    return this.deps.db.lgxRateCard.findUnique({ where: { id } });
  }

  create(tx: Tx, data: Prisma.LgxRateCardUncheckedCreateInput): Promise<RateCardRow> {
    return tx.lgxRateCard.create({ data });
  }

  /** Guarded by `version` (false = someone changed it first). */
  async update(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.LgxRateCardUpdateManyMutationInput,
  ) {
    const { count } = await tx.lgxRateCard.updateMany({
      where: { id, version },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  }

  /** ACTIVE cards in force on `date` for a warehouse (its own + global). */
  inForce(date: Date, warehouseId: string | null): Promise<RateCardRow[]> {
    return this.deps.db.lgxRateCard.findMany({
      where: {
        status: 'ACTIVE',
        effectiveFrom: { lte: date },
        effectiveUntil: { gt: date },
        OR: [{ warehouseId: null }, ...(warehouseId === null ? [] : [{ warehouseId }])],
      },
    });
  }
}
