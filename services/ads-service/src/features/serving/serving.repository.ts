import { type Tx, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

const STATE = {
  variantId: true,
  productId: true,
  active: true,
  recalled: true,
  stockNodeIds: true,
  inStock: true,
  stockSequence: true,
} as const;

export type ProductStateRow = Prisma.AdProductStateGetPayload<{ select: typeof STATE }>;

/** ad_product_states: the ads read model of packs (stock per depot, sale state, recall). */
export class ServingRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  states(variantIds: readonly string[], tx: Tx | Cradle['db'] = this.db) {
    if (variantIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      tx.adProductState.findMany({ where: { variantId: { in: [...variantIds] } }, select: STATE }),
    );
  }

  /** Newer stock only (inventory sequence is monotonic per variant). True when it applied. */
  async setStock(
    tx: Tx,
    variantId: string,
    nodeIds: string[],
    inStock: boolean,
    sequence: number,
  ): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO "ad_product_states" ("variantId", "stockNodeIds", "inStock", "stockSequence", "updatedAt")
      VALUES (${variantId}::uuid, ${nodeIds}::text[], ${inStock}, ${sequence}, now() AT TIME ZONE 'UTC')
      ON CONFLICT ("variantId") DO UPDATE
        SET "stockNodeIds" = EXCLUDED."stockNodeIds", "inStock" = EXCLUDED."inStock",
            "stockSequence" = EXCLUDED."stockSequence", "updatedAt" = EXCLUDED."updatedAt"
        WHERE "ad_product_states"."stockSequence" < EXCLUDED."stockSequence"`;
    return n > 0;
  }

  async setActive(
    tx: Tx,
    variantIds: readonly string[],
    productId: string,
    active: boolean,
  ): Promise<void> {
    for (const variantId of variantIds)
      await tx.adProductState.upsert({
        where: { variantId },
        create: { variantId, productId, active },
        update: { productId, active },
      });
  }

  /** A batch recall (true) or staff confirming it is handled for ads (false). */
  async setRecalled(tx: Tx, variantId: string, recalled: boolean): Promise<void> {
    await tx.adProductState.upsert({
      where: { variantId },
      create: { variantId, recalled },
      update: { recalled },
    });
  }
}
