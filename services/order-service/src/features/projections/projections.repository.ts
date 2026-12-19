import { type Tx, withPrismaErrors } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type {
  FarmFacts,
  VariantFacts,
  VariantShipping,
  WarehouseFacts,
} from './projections.types.js';

/**
 * Only place that touches order_variant_projections / order_farm_projections.
 * [R4] Every write is guarded: a snapshot lands only if (version, occurredAt) is NEWER than the
 * stored one, so out-of-order and duplicate deliveries are no-ops (the inbox also de-dups ids).
 */
export class ProjectionsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  async upsertVariantFacts(
    tx: Tx,
    f: {
      variantId: string;
      productId: string;
      sku: string;
      name: string;
      categoryId: string;
      categoryPath: string[];
      brandId: string;
      hsnCode: string | null;
      gstRate: string | null;
      temperatureClass: string;
      weightGrams: number | null;
      lengthMm: number | null;
      widthMm: number | null;
      heightMm: number | null;
      isActive: boolean;
      minOrderQty: number;
      maxOrderQty: number | null;
      isPrescriptionRequired: boolean;
    },
    version: number,
    at: Date,
  ): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO "order_variant_projections"
        ("variantId", "productId", "sku", "name", "categoryId", "categoryPath", "brandId", "hsnCode",
         "gstRate", "temperatureClass", "isActive", "minOrderQty", "maxOrderQty",
         "isPrescriptionRequired", "weightGrams", "lengthMm", "widthMm", "heightMm",
         "factsVersion", "factsAt", "listedAt", "updatedAt")
      VALUES (${f.variantId}::uuid, ${f.productId}::uuid, ${f.sku}, ${f.name}, ${f.categoryId}::uuid,
         ${f.categoryPath}::uuid[], ${f.brandId}::uuid, ${f.hsnCode}, ${f.gstRate}::numeric,
         ${f.temperatureClass}, ${f.isActive}, ${f.minOrderQty}, ${f.maxOrderQty},
         ${f.isPrescriptionRequired}, ${f.weightGrams}::int, ${f.lengthMm}::int, ${f.widthMm}::int,
         ${f.heightMm}::int, ${version}, ${at}, ${f.isActive ? at : null}, now())
      ON CONFLICT ("variantId") DO UPDATE SET
        "productId" = EXCLUDED."productId", "sku" = EXCLUDED."sku", "name" = EXCLUDED."name",
        "categoryId" = EXCLUDED."categoryId", "categoryPath" = EXCLUDED."categoryPath",
        "brandId" = EXCLUDED."brandId", "hsnCode" = EXCLUDED."hsnCode", "gstRate" = EXCLUDED."gstRate",
        "temperatureClass" = EXCLUDED."temperatureClass", "isActive" = EXCLUDED."isActive",
        "minOrderQty" = EXCLUDED."minOrderQty", "maxOrderQty" = EXCLUDED."maxOrderQty",
        "isPrescriptionRequired" = EXCLUDED."isPrescriptionRequired",
        "weightGrams" = EXCLUDED."weightGrams", "lengthMm" = EXCLUDED."lengthMm",
        "widthMm" = EXCLUDED."widthMm", "heightMm" = EXCLUDED."heightMm",
        "factsVersion" = EXCLUDED."factsVersion", "factsAt" = EXCLUDED."factsAt",
        -- D-76 #14: the first active event sets the listing time; later ones never move it.
        "listedAt" = COALESCE("order_variant_projections"."listedAt", EXCLUDED."listedAt"), "updatedAt" = now()
      WHERE "order_variant_projections"."factsVersion" < EXCLUDED."factsVersion"
         OR ("order_variant_projections"."factsVersion" = EXCLUDED."factsVersion"
             AND ("order_variant_projections"."factsAt" IS NULL
                  OR "order_variant_projections"."factsAt" < EXCLUDED."factsAt"))`;
    return n > 0;
  }

  async deactivateVariant(tx: Tx, variantId: string, version: number, at: Date): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE "order_variant_projections"
      SET "isActive" = false, "factsVersion" = ${version}, "factsAt" = ${at}, "updatedAt" = now()
      WHERE "variantId" = ${variantId}::uuid
        AND ("factsVersion" < ${version}
             OR ("factsVersion" = ${version} AND ("factsAt" IS NULL OR "factsAt" < ${at})))`;
    return n > 0;
  }

  /** A price may arrive before the facts: the row is created inactive until facts land. */
  async upsertPrice(
    tx: Tx,
    variantId: string,
    sellingPrice: string,
    sequence: number,
  ): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO "order_variant_projections" ("variantId", "sellingPrice", "priceVersion", "updatedAt")
      VALUES (${variantId}::uuid, ${sellingPrice}::numeric, ${sequence}, now())
      ON CONFLICT ("variantId") DO UPDATE SET
        "sellingPrice" = EXCLUDED."sellingPrice", "priceVersion" = EXCLUDED."priceVersion", "updatedAt" = now()
      WHERE "order_variant_projections"."priceVersion" < EXCLUDED."priceVersion"`;
    return n > 0;
  }

  /** inventory-service availability; may arrive before the facts (row created inactive). */
  async upsertAvailability(
    tx: Tx,
    variantId: string,
    availableQty: number,
    sequence: number,
  ): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO "order_variant_projections" ("variantId", "availableQty", "stockVersion", "updatedAt")
      VALUES (${variantId}::uuid, ${availableQty}, ${sequence}, now())
      ON CONFLICT ("variantId") DO UPDATE SET
        "availableQty" = EXCLUDED."availableQty", "stockVersion" = EXCLUDED."stockVersion", "updatedAt" = now()
      WHERE "order_variant_projections"."stockVersion" < EXCLUDED."stockVersion"`;
    return n > 0;
  }

  async upsertFarm(
    tx: Tx,
    f: Omit<FarmFacts, 'sourceVersion'>,
    version: number,
    at: Date,
  ): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO "order_farm_projections"
        ("farmId", "ownerUserId", "farmCode", "name", "category", "productionTypes", "gstin",
         "stateCode", "territoryCode", "pinCode", "status", "sourceVersion", "sourceAt", "updatedAt")
      VALUES (${f.farmId}::uuid, ${f.ownerUserId}::uuid, ${f.farmCode}, ${f.name}, ${f.category},
         ${f.productionTypes}::text[], ${f.gstin}, ${f.stateCode}, ${f.territoryCode}, ${f.pinCode},
         ${f.status}, ${version}, ${at}, now())
      ON CONFLICT ("farmId") DO UPDATE SET
        "ownerUserId" = EXCLUDED."ownerUserId", "farmCode" = EXCLUDED."farmCode", "name" = EXCLUDED."name",
        "category" = EXCLUDED."category", "productionTypes" = EXCLUDED."productionTypes",
        "gstin" = EXCLUDED."gstin", "stateCode" = EXCLUDED."stateCode",
        "territoryCode" = EXCLUDED."territoryCode", "pinCode" = EXCLUDED."pinCode",
        "status" = EXCLUDED."status", "sourceVersion" = EXCLUDED."sourceVersion",
        "sourceAt" = EXCLUDED."sourceAt", "updatedAt" = now()
      WHERE "order_farm_projections"."sourceVersion" < EXCLUDED."sourceVersion"
         OR ("order_farm_projections"."sourceVersion" = EXCLUDED."sourceVersion"
             AND "order_farm_projections"."sourceAt" < EXCLUDED."sourceAt")`;
    return n > 0;
  }

  async variants(ids: readonly string[]): Promise<VariantFacts[]> {
    const rows = await withPrismaErrors(() =>
      this.db.orderVariantProjection.findMany({ where: { variantId: { in: [...ids] } } }),
    );
    return rows.map((r) => ({
      variantId: r.variantId,
      productId: r.productId,
      sku: r.sku,
      name: r.name,
      categoryId: r.categoryId,
      categoryPath: r.categoryPath,
      brandId: r.brandId,
      hsnCode: r.hsnCode,
      gstRate: r.gstRate === null ? null : r.gstRate.toFixed(2),
      sellingPrice: r.sellingPrice === null ? null : r.sellingPrice.toFixed(2),
      temperatureClass: r.temperatureClass,
      weightGrams: r.weightGrams,
      lengthMm: r.lengthMm,
      widthMm: r.widthMm,
      heightMm: r.heightMm,
      isActive: r.isActive,
      minOrderQty: r.minOrderQty,
      maxOrderQty: r.maxOrderQty,
      isPrescriptionRequired: r.isPrescriptionRequired,
      availableQty: r.availableQty,
      hasFacts: r.factsVersion >= 0n,
    }));
  }

  /** D-76 #9: active variants per root category, and how many of them are in `sold`. */
  async liquidity(
    sold: readonly string[],
  ): Promise<{ categoryId: string | null; active: number; sold: number }[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<{ categoryId: string | null; active: number; sold: number }[]>`
        SELECT COALESCE("categoryPath"[1], "categoryId")::text AS "categoryId", COUNT(*)::int AS "active",
          (COUNT(*) FILTER (WHERE "variantId" = ANY(${sold as string[]}::uuid[])))::int AS "sold"
        FROM "order_variant_projections" WHERE "isActive"
        GROUP BY 1 ORDER BY 2 DESC, 1`,
    );
  }

  /** D-76 #14: listing time of the variants listed since the column exists. */
  async listed(): Promise<{ variantId: string; listedAt: Date }[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<{ variantId: string; listedAt: Date }[]>`
        SELECT "variantId", "listedAt" FROM "order_variant_projections" WHERE "listedAt" IS NOT NULL`,
    );
  }

  /** D-76 drill rows: name, Farm ID, persona and territory by farm id (unknown ids left out). */
  async farmLabels(farmIds: readonly string[]) {
    return withPrismaErrors(() =>
      this.db.orderFarmProjection.findMany({
        where: { farmId: { in: [...new Set(farmIds)] } },
        select: { farmId: true, name: true, farmCode: true, category: true, territoryCode: true },
      }),
    );
  }

  /** Farm names by id (unknown ids are left out). */
  async farmNames(farmIds: readonly string[]): Promise<Map<string, string>> {
    const rows = await withPrismaErrors(() =>
      this.db.orderFarmProjection.findMany({
        where: { farmId: { in: [...new Set(farmIds)] } },
        select: { farmId: true, name: true },
      }),
    );
    return new Map(rows.map((r) => [r.farmId, r.name]));
  }

  async farm(farmId: string): Promise<FarmFacts | null> {
    const r = await withPrismaErrors(() =>
      this.db.orderFarmProjection.findUnique({ where: { farmId } }),
    );
    return r === null
      ? null
      : {
          farmId: r.farmId,
          ownerUserId: r.ownerUserId,
          farmCode: r.farmCode,
          name: r.name,
          category: r.category,
          productionTypes: r.productionTypes,
          gstin: r.gstin,
          stateCode: r.stateCode,
          territoryCode: r.territoryCode,
          pinCode: r.pinCode,
          status: r.status,
          sourceVersion: Number(r.sourceVersion),
        };
  }

  /** D-80: warehouse.upserted.v1, applied only when newer. */
  async upsertWarehouse(tx: Tx, w: WarehouseFacts, version: number): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO "order_warehouses"
        ("warehouseId", "code", "name", "type", "status", "stateCode", "gstin", "pinCode",
         "latitude", "longitude", "hasColdChain", "servesAllPins", "allPinsPriority", "priority",
         "sourceVersion", "updatedAt")
      VALUES (${w.warehouseId}::uuid, ${w.code}, ${w.name}, ${w.type}, ${w.status}, ${w.stateCode},
         ${w.gstin}, ${w.pinCode}, ${w.lat}::numeric, ${w.lng}::numeric, ${w.hasColdChain},
         ${w.servesAllPins}, ${w.allPinsPriority}, ${w.priority}, ${version}, now())
      ON CONFLICT ("warehouseId") DO UPDATE SET
        "code" = EXCLUDED."code", "name" = EXCLUDED."name", "type" = EXCLUDED."type",
        "status" = EXCLUDED."status", "stateCode" = EXCLUDED."stateCode", "gstin" = EXCLUDED."gstin",
        "pinCode" = EXCLUDED."pinCode", "latitude" = EXCLUDED."latitude", "longitude" = EXCLUDED."longitude",
        "hasColdChain" = EXCLUDED."hasColdChain", "servesAllPins" = EXCLUDED."servesAllPins",
        "allPinsPriority" = EXCLUDED."allPinsPriority", "priority" = EXCLUDED."priority",
        "sourceVersion" = EXCLUDED."sourceVersion", "updatedAt" = now()
      WHERE "order_warehouses"."sourceVersion" < EXCLUDED."sourceVersion"`;
    return n > 0;
  }

  /** A discarded draft: removed unless a newer snapshot is stored. */
  async deleteWarehouse(tx: Tx, warehouseId: string, version: number): Promise<boolean> {
    const n = await tx.$executeRaw`
      DELETE FROM "order_warehouses"
      WHERE "warehouseId" = ${warehouseId}::uuid AND "sourceVersion" < ${version}`;
    return n > 0;
  }

  async warehouses(): Promise<WarehouseFacts[]> {
    const rows = await withPrismaErrors(() => this.db.orderWarehouse.findMany());
    return rows.map((r) => ({
      warehouseId: r.warehouseId,
      code: r.code,
      name: r.name,
      type: r.type,
      status: r.status,
      stateCode: r.stateCode,
      gstin: r.gstin,
      pinCode: r.pinCode,
      lat: r.latitude === null ? null : r.latitude.toNumber(),
      lng: r.longitude === null ? null : r.longitude.toNumber(),
      hasColdChain: r.hasColdChain,
      servesAllPins: r.servesAllPins,
      allPinsPriority: r.allPinsPriority,
      priority: r.priority,
    }));
  }

  /** D-80 backfill 1: projected variant ids after `after` (keyset), `limit` at a time. */
  async variantIdsAfter(after: string | null, limit: number): Promise<string[]> {
    const rows = await withPrismaErrors(
      () =>
        this.db.$queryRaw<{ variantId: string }[]>`
        SELECT "variantId" FROM "order_variant_projections"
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
        UPDATE "order_variant_projections" p SET "weightGrams" = r."weightGrams", "lengthMm" = r."lengthMm",
          "widthMm" = r."widthMm", "heightMm" = r."heightMm", "updatedAt" = now()
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(
          "variantId" uuid, "weightGrams" int, "lengthMm" int, "widthMm" int, "heightMm" int, "version" int)
        WHERE p."variantId" = r."variantId" AND COALESCE(p."factsVersion", 0) <= r."version"`,
    );
  }
}
