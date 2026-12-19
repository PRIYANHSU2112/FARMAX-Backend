import { type Tx, withPrismaErrors } from '@farmx/database';
import { DeliveryReadModel } from '@farmx/database/client';
import type { DeliveryRates } from '@farmx/infra/delivery';
import type { Cradle } from '@fastify/awilix';

/** D-80 backfill 1: weight + pack dims of a variant at product-service facts `version`. */
export interface VariantShipping {
  variantId: string;
  weightGrams: number | null;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  version: number;
}

export interface VariantFactsRow {
  variantId: string;
  productId: string;
  sku: string;
  name: string;
  isActive: boolean;
  temperatureClass: string;
  /** Root catalog category (null on rows written before D-56 P3 and not backfilled). */
  rootCategoryId: string | null;
  /** Gross grams of one pack; null = unknown. */
  weightGrams: number | null;
  /** D-80: pack size in mm; null = unknown. */
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
}

/** What a product event writes (older callers may omit the D-56 P3 fields). */
export type VariantFactsWrite = Omit<
  VariantFactsRow,
  'rootCategoryId' | 'weightGrams' | 'lengthMm' | 'widthMm' | 'heightMm'
> &
  Partial<
    Pick<VariantFactsRow, 'rootCategoryId' | 'weightGrams' | 'lengthMm' | 'widthMm' | 'heightMm'>
  >;

/** Only place that touches `inventory_variant_projections` (written by product events only). */
export class ProjectionsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** Newer snapshot wins: (version, occurredAt) must be greater than what is stored. */
  async upsertVariant(tx: Tx, f: VariantFactsWrite, version: number, at: Date): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO "inventory_variant_projections"
        ("variantId", "productId", "sku", "name", "isActive", "temperatureClass", "rootCategoryId",
         "weightGrams", "lengthMm", "widthMm", "heightMm", "factsVersion", "factsAt", "updatedAt")
      VALUES (${f.variantId}::uuid, ${f.productId}::uuid, ${f.sku}, ${f.name}, ${f.isActive},
         ${f.temperatureClass}, ${f.rootCategoryId ?? null}::uuid, ${f.weightGrams ?? null}::int,
         ${f.lengthMm ?? null}::int, ${f.widthMm ?? null}::int, ${f.heightMm ?? null}::int,
         ${version}, ${at}, now())
      ON CONFLICT ("variantId") DO UPDATE SET
        "productId" = EXCLUDED."productId", "sku" = EXCLUDED."sku", "name" = EXCLUDED."name",
        "isActive" = EXCLUDED."isActive", "temperatureClass" = EXCLUDED."temperatureClass",
        "rootCategoryId" = EXCLUDED."rootCategoryId", "weightGrams" = EXCLUDED."weightGrams",
        "lengthMm" = EXCLUDED."lengthMm", "widthMm" = EXCLUDED."widthMm", "heightMm" = EXCLUDED."heightMm",
        "factsVersion" = EXCLUDED."factsVersion", "factsAt" = EXCLUDED."factsAt", "updatedAt" = now()
      WHERE "inventory_variant_projections"."factsVersion" < EXCLUDED."factsVersion"
         OR ("inventory_variant_projections"."factsVersion" = EXCLUDED."factsVersion"
             AND ("inventory_variant_projections"."factsAt" IS NULL
                  OR "inventory_variant_projections"."factsAt" < EXCLUDED."factsAt"))`;
    return n === 1;
  }

  async deactivate(tx: Tx, variantId: string, version: number, at: Date): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE "inventory_variant_projections"
      SET "isActive" = false, "factsVersion" = ${version}, "factsAt" = ${at}, "updatedAt" = now()
      WHERE "variantId" = ${variantId}::uuid AND "factsVersion" <= ${version}`;
    return n === 1;
  }

  findMany(ids: readonly string[], tx?: Tx): Promise<VariantFactsRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      (tx ?? this.db).inventoryVariantProjection.findMany({
        where: { variantId: { in: [...ids] } },
        select: {
          variantId: true,
          productId: true,
          sku: true,
          name: true,
          isActive: true,
          temperatureClass: true,
          rootCategoryId: true,
          weightGrams: true,
          lengthMm: true,
          widthMm: true,
          heightMm: true,
        },
      }),
    );
  }

  /** D-80 backfill 1: projected variant ids after `after` (keyset), `limit` at a time. */
  async variantIdsAfter(after: string | null, limit: number): Promise<string[]> {
    const rows = await withPrismaErrors(
      () =>
        this.db.$queryRaw<{ variantId: string }[]>`
        SELECT "variantId" FROM "inventory_variant_projections"
        WHERE ${after}::uuid IS NULL OR "variantId" > ${after}::uuid
        ORDER BY "variantId" LIMIT ${limit}`,
    );
    return rows.map((r) => r.variantId);
  }

  /**
   * D-80 backfill 1: weight + pack dims from product-service facts. Skips a row whose stored facts
   * are newer (a live event already landed), so it is safe beside the consumer and to repeat.
   */
  async setShipping(rows: readonly VariantShipping[]): Promise<number> {
    if (rows.length === 0) return 0;
    return withPrismaErrors(
      () =>
        this.db.$executeRaw`
        UPDATE "inventory_variant_projections" p SET "weightGrams" = r."weightGrams", "lengthMm" = r."lengthMm",
          "widthMm" = r."widthMm", "heightMm" = r."heightMm", "updatedAt" = now()
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(
          "variantId" uuid, "weightGrams" int, "lengthMm" int, "widthMm" int, "heightMm" int, "version" int)
        WHERE p."variantId" = r."variantId" AND COALESCE(p."factsVersion", 0) <= r."version"`,
    );
  }
}

/** `inventory_delivery_rates`, `_lanes`, `_lane_chunks` (D-80 P5 read models). */
export class DeliveryCostRepository extends DeliveryReadModel<DeliveryRates> {
  constructor({ db }: Pick<Cradle, 'db'>) {
    super(db, 'inventory');
  }
}
