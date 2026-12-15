import { type Tx, cursorArgs } from '@farmx/database';
import { type Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';

export type SuspensionRow = Prisma.PrdListingSuspensionGetPayload<object>;

/** Facts the licence rule needs about one variant. */
export interface VariantSupplyFacts {
  variantId: string;
  categoryId: string;
  inStock: boolean;
  suppliers: { vendorId: string; status: string; coverage: Record<string, string | null> }[];
}

/** The only place that touches product_vendor_* and product_listing_suspensions. */
export interface VendorItemRow {
  variantId: string;
  productId: string;
  name: string;
  variantName: string;
  packSize: string;
  packUnit: string | null;
  unitsPerPack: number;
  categoryId: string;
  brandName: string;
  rev: string;
  changedAt: Date;
  status: string;
}

export class VendorSupplyRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  /** Coverage snapshot, newest version wins; false = stale. */
  async applyCoverage(tx: Tx, vendorId: string, version: number, status: string, coverage: Record<string, string | null>): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO "product_vendor_facts" ("vendorId", "status", "coverage", "coverageVersion", "updatedAt")
      VALUES (${vendorId}::uuid, ${status}, ${JSON.stringify(coverage)}::jsonb, ${version}, (now() AT TIME ZONE 'UTC'))
      ON CONFLICT ("vendorId") DO UPDATE SET "status" = EXCLUDED."status", "coverage" = EXCLUDED."coverage",
        "coverageVersion" = EXCLUDED."coverageVersion", "updatedAt" = (now() AT TIME ZONE 'UTC')
      WHERE "product_vendor_facts"."coverageVersion" < EXCLUDED."coverageVersion"`;
    return n > 0;
  }

  /** Supply snapshot (whole list), newest version wins. Returns the variants touched (old ∪ new), or null when stale. */
  async applySupply(tx: Tx, vendorId: string, version: number, variantIds: readonly string[]): Promise<string[] | null> {
    const n = await tx.$executeRaw`
      INSERT INTO "product_vendor_facts" ("vendorId", "supplyVersion", "updatedAt")
      VALUES (${vendorId}::uuid, ${version}, (now() AT TIME ZONE 'UTC'))
      ON CONFLICT ("vendorId") DO UPDATE SET "supplyVersion" = EXCLUDED."supplyVersion", "updatedAt" = (now() AT TIME ZONE 'UTC')
      WHERE "product_vendor_facts"."supplyVersion" < EXCLUDED."supplyVersion"`;
    if (n === 0) return null;
    const old = await tx.prdVendorSupply.findMany({ where: { vendorId }, select: { variantId: true } });
    await tx.prdVendorSupply.deleteMany({ where: { vendorId } });
    // Only variants this service knows (unknown ids are ignored; they arrive with product events).
    if (variantIds.length > 0)
      await tx.$executeRaw`
        INSERT INTO "product_vendor_supply" ("vendorId", "variantId")
        SELECT ${vendorId}::uuid, v."id" FROM "product_variants" v WHERE v."id" = ANY(${[...variantIds]}::uuid[])
        ON CONFLICT DO NOTHING`;
    return [...new Set([...old.map((o) => o.variantId), ...variantIds])];
  }

  variantsOfVendor(tx: Tx, vendorId: string): Promise<string[]> {
    return tx.prdVendorSupply.findMany({ where: { vendorId }, select: { variantId: true } }).then((r) => r.map((x) => x.variantId));
  }

  /** D-79 #109: variants this vendor supplies in these categories (≤ 5 000), with the current listing hold. */
  vendorVariants(vendorId: string, categoryIds: readonly string[]) {
    return this.deps.db.$queryRaw<{ variantId: string; categoryId: string; hold: string | null }[]>`
      SELECT v."id" AS "variantId", p."categoryId", v."listingHold" AS "hold"
      FROM "product_vendor_supply" s
      JOIN "product_variants" v ON v."id" = s."variantId"
      JOIN "products" p ON p."id" = v."productId"
      WHERE s."vendorId" = ${vendorId}::uuid AND p."categoryId" = ANY(${[...categoryIds]}::uuid[])
      LIMIT 5000`;
  }

  /** Facts outside a transaction (read-only callers). */
  readFacts(variantIds: readonly string[]): Promise<VariantSupplyFacts[]> {
    return this.facts(this.deps.db, variantIds);
  }

  async hasSuppliers(tx: Tx, variantId: string): Promise<boolean> {
    return (await tx.prdVendorSupply.count({ where: { variantId } })) > 0;
  }

  /** Category, stock and suppliers (with coverage) of each variant, in one round trip. */
  async facts(tx: Tx, variantIds: readonly string[]): Promise<VariantSupplyFacts[]> {
    if (variantIds.length === 0) return [];
    const rows = await tx.$queryRaw<{ variantId: string; categoryId: string; inStock: boolean | null; vendorId: string | null; status: string | null; coverage: unknown }[]>`
      SELECT v."id" AS "variantId", p."categoryId", a."inStock", s."vendorId", f."status", f."coverage"
      FROM "product_variants" v
      JOIN "products" p ON p."id" = v."productId"
      LEFT JOIN "variant_availability" a ON a."variantId" = v."id"
      LEFT JOIN "product_vendor_supply" s ON s."variantId" = v."id"
      LEFT JOIN "product_vendor_facts" f ON f."vendorId" = s."vendorId"
      WHERE v."id" = ANY(${[...variantIds]}::uuid[])`;
    const out = new Map<string, VariantSupplyFacts>();
    for (const r of rows) {
      const f = out.get(r.variantId) ?? { variantId: r.variantId, categoryId: r.categoryId, inStock: r.inStock === true, suppliers: [] };
      if (r.vendorId !== null)
        f.suppliers.push({ vendorId: r.vendorId, status: r.status ?? 'ACTIVE', coverage: (r.coverage ?? {}) as Record<string, string | null> });
      out.set(r.variantId, f);
    }
    return [...out.values()];
  }

  openOf(tx: Tx, variantId: string, reason: string) {
    return tx.prdListingSuspension.findMany({ where: { variantId, reason, closedAt: null } });
  }

  async open(tx: Tx, data: { variantId: string; reason: string; sourceRef: string; note?: string | null; openedBy?: string | null }): Promise<SuspensionRow | null> {
    // One open row per variant × reason × sourceRef (partial unique index): a duplicate is a no-op.
    const rows = await tx.$queryRaw<SuspensionRow[]>`
      INSERT INTO "product_listing_suspensions" ("id", "variantId", "reason", "sourceRef", "note", "openedBy", "openedAt")
      VALUES (${uuidv7()}::uuid, ${data.variantId}::uuid, ${data.reason}, ${data.sourceRef}, ${data.note ?? null}, ${data.openedBy ?? null}::uuid, (now() AT TIME ZONE 'UTC'))
      ON CONFLICT DO NOTHING RETURNING *`;
    return rows[0] ?? null;
  }

  close(tx: Tx, ids: readonly string[], closedBy: string | null) {
    return tx.prdListingSuspension.updateMany({ where: { id: { in: [...ids] }, closedAt: null }, data: { closedAt: new Date(), closedBy } });
  }

  find(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).prdListingSuspension.findUnique({ where: { id } });
  }

  /** listingHold = reason of the oldest open suspension (null = listed). */
  async refreshHold(tx: Tx, variantId: string): Promise<void> {
    await tx.$executeRaw`
      UPDATE "product_variants" SET "listingHold" = (
        SELECT s."reason" FROM "product_listing_suspensions" s
        WHERE s."variantId" = ${variantId}::uuid AND s."closedAt" IS NULL ORDER BY s."openedAt" LIMIT 1)
      WHERE "id" = ${variantId}::uuid`;
  }

  list(q: { variantId?: string; reason?: string; open?: boolean; cursor?: string; limit: number }) {
    return this.deps.db.prdListingSuspension.findMany({
      where: {
        ...(q.variantId === undefined ? {} : { variantId: q.variantId }),
        ...(q.reason === undefined ? {} : { reason: q.reason }),
        ...(q.open === undefined ? {} : q.open ? { closedAt: null } : { closedAt: { not: null } }),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
  }

  variantExists(variantId: string) {
    return this.deps.db.productVariant.findUnique({ where: { id: variantId }, select: { id: true } });
  }

  /** D-79 #48: variants this vendor supplies with name, pack and revision (`productVersion.variantVersion`), at most 5000. */
  vendorItems(vendorId: string) {
    return this.deps.db.$queryRaw<VendorItemRow[]>`
      SELECT v."id" AS "variantId", p."id" AS "productId", p."name", v."name" AS "variantName",
             v."packSize"::text AS "packSize", u."label" AS "packUnit", v."unitsPerPack", p."categoryId", p."brandName",
             (p."version"::text || '.' || v."version"::text) AS "rev", GREATEST(p."updatedAt", v."updatedAt") AS "changedAt",
             p."status"::text AS "status"
      FROM "product_vendor_supply" s
      JOIN "product_variants" v ON v."id" = s."variantId" AND v."deletedAt" IS NULL
      JOIN "products" p ON p."id" = v."productId" AND p."deletedAt" IS NULL
      LEFT JOIN "product_lookups" u ON u."id" = v."packUnitId"
      WHERE s."vendorId" = ${vendorId}::uuid
      ORDER BY p."name", v."sortOrder", v."id"
      LIMIT 5000`;
  }

  /** Product of a live variant this vendor supplies (null = not supplied or deleted: the caller answers 404). */
  async suppliedProduct(vendorId: string, variantId: string): Promise<string | null> {
    const rows = await this.deps.db.$queryRaw<{ productId: string }[]>`
      SELECT v."productId" FROM "product_vendor_supply" s
      JOIN "product_variants" v ON v."id" = s."variantId" AND v."deletedAt" IS NULL
      WHERE s."vendorId" = ${vendorId}::uuid AND s."variantId" = ${variantId}::uuid`;
    return rows[0]?.productId ?? null;
  }
}
