import { type Tx, cursorArgs } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export interface ItemQuery {
  q?: string;
  hsn?: string;
  missingUnit?: boolean;
  cursor?: string;
  limit: number;
}

/** Only place that touches `acc_items`. */
export class ItemsRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  async put(tx: Tx, { variantId, ...data }: Prisma.AccItemUncheckedCreateInput): Promise<void> {
    await tx.accItem.upsert({ where: { variantId }, create: { variantId, ...data }, update: data });
  }

  list(q: ItemQuery) {
    const { skip, take, cursor } = cursorArgs(q);
    return this.deps.db.accItem.findMany({
      where: {
        active: true,
        ...(q.hsn === undefined ? {} : { hsn: { startsWith: q.hsn } }),
        ...(q.missingUnit === true ? { uqc: null } : {}),
        ...(q.q === undefined
          ? {}
          : {
              OR: [
                { sku: { startsWith: q.q.toUpperCase() } },
                { name: { contains: q.q, mode: 'insensitive' as const } },
              ],
            }),
      },
      orderBy: { variantId: 'desc' },
      take,
      ...(cursor === undefined ? {} : { cursor: { variantId: cursor.id }, skip }),
    });
  }

  units(variantIds: readonly string[]) {
    return this.deps.db.accItem.findMany({
      where: { variantId: { in: [...variantIds] } },
      select: { variantId: true, uqc: true, name: true },
    });
  }
}
