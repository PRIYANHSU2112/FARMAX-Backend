import { FEED_ORDER, type FeedPosition, feedWhere } from '@farmx/common/feeds';
import type { SlaRow } from '@farmx/common/metrics';
import { toCounts } from '@farmx/common/stats';
import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type {
  AdminListQuery,
  IngredientInput,
  MediaInput,
  ProductStatus,
  PublicSort,
  VariantInput,
  ProductStats,
  VariantListQuery,
} from './products.types.js';

// ── Selects ──

const LOOKUP_REF = { select: { id: true, code: true, label: true } } as const;

export const VARIANT_SELECT = {
  id: true,
  productId: true,
  sku: true,
  barcode: true,
  name: true,
  packSize: true,
  packUnit: LOOKUP_REF,
  unitsPerPack: true,
  mrp: true,
  minOrderQty: true,
  maxOrderQty: true,
  isB2cEligible: true,
  weightGrams: true,
  uqc: true,
  lengthMm: true,
  widthMm: true,
  heightMm: true,
  hsnCode: true,
  gstRate: true,
  isDefault: true,
  isActive: true,
  // D-79: "Unavailable: supplier licence" (LICENCE_UNCOVERED) or a staff hold; null = listed.
  listingHold: true,
  sortOrder: true,
  version: true,
  price: { select: { sellingPrice: true } },
  availability: { select: { availableQty: true, inStock: true, lowStock: true } },
} satisfies Prisma.ProductVariantSelect;

const LIVE = { deletedAt: null } as const;

const MEDIA_SELECT = {
  id: true,
  variantId: true,
  kind: true,
  docType: true,
  url: true,
  mediaId: true,
  title: true,
  sortOrder: true,
  isPrimary: true,
} satisfies Prisma.ProductMediaSelect;

export const DETAIL_SELECT = {
  id: true,
  name: true,
  slug: true,
  productCode: true,
  shortDescription: true,
  description: true,
  categoryId: true,
  brandId: true,
  brandName: true,
  genericName: true,
  dosageForm: LOOKUP_REF,
  routes: { select: { lookup: LOOKUP_REF } },
  species: { select: { lookup: { select: { id: true, code: true, label: true, meta: true } } } },
  productionStages: true,
  diseases: {
    where: { disease: { deletedAt: null } },
    orderBy: { disease: { sortOrder: 'asc' } },
    select: { disease: { select: { id: true, name: true, slug: true, iconUrl: true } } },
  },
  indications: true,
  dosageInstructions: true,
  contraindications: true,
  sideEffects: true,
  precautions: true,
  withdrawalMeatDays: true,
  withdrawalEggDays: true,
  manufacturerName: true,
  manufacturerAddress: true,
  marketerName: true,
  drugSchedule: true,
  registrationAuthority: true,
  registrationNo: true,
  drugLicenseNo: true,
  manufacturingLicenseNo: true,
  isPrescriptionRequired: true,
  isVetConsultRequired: true,
  isAntimicrobial: true,
  temperatureClass: true,
  storageMinTempC: true,
  storageMaxTempC: true,
  isFreezeSensitive: true,
  isLightSensitive: true,
  isHumiditySensitive: true,
  storageInstructions: true,
  shelfLifeMonths: true,
  hazardClass: true,
  unNumber: true,
  hsnCode: true,
  gstRate: true,
  countryOfOrigin: true,
  tags: true,
  seoTitle: true,
  seoDescription: true,
  attributes: true,
  isFeatured: true,
  isActive: true,
  status: true,
  submittedByUserId: true,
  submittedAt: true,
  publishedByUserId: true,
  publishedAt: true,
  minPrice: true,
  maxPrice: true,
  maxDiscountPercent: true,
  ratingAvg: true,
  ratingCount: true,
  version: true,
  createdByUserId: true,
  updatedByUserId: true,
  createdAt: true,
  updatedAt: true,
  ingredients: {
    orderBy: { sortOrder: 'asc' },
    select: {
      id: true,
      name: true,
      strength: true,
      unit: LOOKUP_REF,
      perQuantity: true,
      perUnit: LOOKUP_REF,
    },
  },
  variants: { where: LIVE, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: VARIANT_SELECT },
  media: { where: LIVE, orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }], select: MEDIA_SELECT },
} satisfies Prisma.ProductSelect;

export type ProductRecord = Prisma.ProductGetPayload<{ select: typeof DETAIL_SELECT }>;
/** D-80: a variant the delivery fee cannot weigh or size (category defaults are used). */
const NO_SHIPPING: Prisma.ProductVariantWhereInput[] = [
  { weightGrams: null },
  { lengthMm: null },
  { widthMm: null },
  { heightMm: null },
];

export type VariantRecord = Prisma.ProductVariantGetPayload<{ select: typeof VARIANT_SELECT }>;

const CARD_SELECT = {
  id: true,
  name: true,
  slug: true,
  productCode: true,
  shortDescription: true,
  categoryId: true,
  brandId: true,
  brandName: true,
  genericName: true,
  dosageForm: LOOKUP_REF,
  isPrescriptionRequired: true,
  temperatureClass: true,
  isFeatured: true,
  minPrice: true,
  maxPrice: true,
  ratingAvg: true,
  ratingCount: true,
  media: {
    where: { ...LIVE, kind: 'IMAGE', variantId: null },
    orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }],
    take: 1,
    select: { url: true },
  },
  variants: {
    where: { ...LIVE, isActive: true },
    orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }],
    select: VARIANT_SELECT,
  },
} satisfies Prisma.ProductSelect;

export type CardRecord = Prisma.ProductGetPayload<{ select: typeof CARD_SELECT }>;

const ADMIN_ROW_SELECT = {
  id: true,
  name: true,
  slug: true,
  productCode: true,
  categoryId: true,
  brandId: true,
  brandName: true,
  status: true,
  drugSchedule: true,
  temperatureClass: true,
  isActive: true,
  isFeatured: true,
  updatedAt: true,
  version: true,
  _count: { select: { variants: { where: LIVE } } },
  variants: { where: { ...LIVE, isDefault: true }, take: 1, select: { sku: true } },
} satisfies Prisma.ProductSelect;

const VARIANT_ROW_SELECT = {
  id: true,
  productId: true,
  sku: true,
  barcode: true,
  name: true,
  packSize: true,
  packUnitId: true,
  unitsPerPack: true,
  mrp: true,
  hsnCode: true,
  gstRate: true,
  isDefault: true,
  isActive: true,
  version: true,
  updatedAt: true,
  product: {
    select: {
      name: true,
      productCode: true,
      status: true,
      categoryId: true,
      brandId: true,
      brandName: true,
    },
  },
  price: { select: { sellingPrice: true, currency: true, effectiveFrom: true } },
} satisfies Prisma.ProductVariantSelect;

export type VariantRowRecord = Prisma.ProductVariantGetPayload<{
  select: typeof VARIANT_ROW_SELECT;
}>;

export type AdminRowRecord = Prisma.ProductGetPayload<{ select: typeof ADMIN_ROW_SELECT }>;

/** Scalar product columns written by create/update (relations handled separately). */
export type ProductData = Omit<
  Prisma.ProductUncheckedCreateInput,
  | 'id'
  | 'routes'
  | 'species'
  | 'ingredients'
  | 'variants'
  | 'media'
  | 'createdByUserId'
  | 'updatedByUserId'
  | 'version'
>;

export interface StorefrontFilter {
  /** Search candidates (already ranked); undefined = no text search. */
  ids?: string[];
  /** Category subtree ∩ visible categories; undefined = any visible. */
  categoryIds?: string[];
  brandIds?: string[];
  dosageForm?: string;
  species?: string[];
  route?: string[];
  /** Linked to any of these diseases (already resolved to live + active ids). */
  diseaseIds?: string[];
  /** Lists any of these FLOCK_STAGE codes (GIN index on productionStages). */
  flockStages?: string[];
  isPrescriptionRequired?: boolean;
  temperatureClass?: string;
  /** true = some live variant has sellable stock (at `nodeId` when set, else network-wide). */
  inStock?: boolean;
  /** Inventory node (warehouse) for `inStock`; ignored when inStock is not true. */
  nodeId?: string;
  minPrice?: number;
  maxPrice?: number;
  /** Published average ≥ this ("4★ & up"). */
  minRating?: number;
  isFeatured?: boolean;
  attrs: { key: string; values: (string | number | boolean)[]; multi: boolean }[];
}

type Client = Cradle['db'] | Tx;

const refLockKey = (type: 'CATEGORY' | 'BRAND', id: string) => `product-ref:${type}:${id}`;

/** Only place that queries the product-service product tables. */
export class ProductsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-76 #74: products sent for review (entered = submitted, decided = approved, or sent back). shortcut: a send-back has no timestamp of its own, so it reads updatedAt (a later edit moves it); add a reviewedAt column if this SLA is disputed. */
  reviewSlaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<SlaRow[]>`
      SELECT "submittedAt" AS "enteredAt",
             CASE WHEN "status" = 'PENDING_REVIEW' THEN NULL
                  WHEN "approvedAt" >= "submittedAt" THEN "approvedAt"
                  ELSE "updatedAt" END AS "decidedAt"
      FROM "products"
      WHERE "submittedAt" IS NOT NULL
        AND ("status" = 'PENDING_REVIEW' OR ("submittedAt" >= ${gte} AND "submittedAt" < ${lt}))`,
    );
  }

  // ── Locks & references (safe-delete protocol, plan §E) ──

  /** Row lock on a live product: serialises every variant/default change on it. */
  async lockProduct(tx: Tx, id: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "products" WHERE "id" = ${id}::uuid AND "deletedAt" IS NULL FOR UPDATE`;
    return rows.length === 1;
  }

  /** Shared lock on a category/brand reference: many product writes may assign it concurrently. */
  async lockReferenceShared(tx: Tx, type: 'CATEGORY' | 'BRAND', id: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${refLockKey(type, id)}))`;
  }

  /** Exclusive lock: waits for in-flight assigning transactions, blocks new ones. */
  async lockReferenceExclusive(tx: Tx, type: 'CATEGORY' | 'BRAND', id: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${refLockKey(type, id)}))`;
  }

  async isBlocked(tx: Tx, type: 'CATEGORY' | 'BRAND', id: string): Promise<boolean> {
    const row = await tx.productReferenceBlock.findUnique({
      where: { refType_refId: { refType: type, refId: id } },
      select: { id: true },
    });
    return row !== null;
  }

  countUsing(tx: Tx, type: 'CATEGORY' | 'BRAND', id: string): Promise<number> {
    return tx.product.count({
      where: { ...LIVE, ...(type === 'CATEGORY' ? { categoryId: id } : { brandId: id }) },
    });
  }

  async block(tx: Tx, type: 'CATEGORY' | 'BRAND', id: string): Promise<void> {
    await tx.productReferenceBlock.upsert({
      where: { refType_refId: { refType: type, refId: id } },
      create: { refType: type, refId: id },
      update: {},
    });
  }

  async unblock(type: 'CATEGORY' | 'BRAND', id: string): Promise<void> {
    await withPrismaErrors(() =>
      this.db.productReferenceBlock.deleteMany({ where: { refType: type, refId: id } }),
    );
  }

  // ── Reads ──

  findDetail(id: string, client: Client = this.db): Promise<ProductRecord | null> {
    return withPrismaErrors(() =>
      client.product.findFirst({ where: { id, ...LIVE }, select: DETAIL_SELECT }),
    );
  }

  findDetailBy(where: { id: string } | { slug: string }): Promise<ProductRecord | null> {
    return withPrismaErrors(() =>
      this.db.product.findFirst({ where: { ...where, ...LIVE }, select: DETAIL_SELECT }),
    );
  }

  async slugsStartingWith(tx: Tx, base: string): Promise<Set<string>> {
    const rows = await tx.product.findMany({
      where: { ...LIVE, slug: { startsWith: base } },
      select: { slug: true },
    });
    return new Set(rows.map((r) => r.slug));
  }

  async slugTaken(tx: Tx, slug: string, excludeId?: string): Promise<boolean> {
    const row = await tx.product.findFirst({
      where: { ...LIVE, slug, ...(excludeId === undefined ? {} : { id: { not: excludeId } }) },
      select: { id: true },
    });
    return row !== null;
  }

  async nextProductSeq(tx: Tx): Promise<bigint> {
    const rows = await tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('product_code_seq') AS n`;
    return rows[0]?.n ?? 1n;
  }

  /** SKUs / barcodes already used by another live variant. */
  async variantKeyConflicts(
    tx: Tx,
    skus: readonly string[],
    barcodes: readonly string[],
    excludeVariantId?: string,
  ): Promise<{ skus: string[]; barcodes: string[] }> {
    if (skus.length === 0 && barcodes.length === 0) return { skus: [], barcodes: [] };
    const rows = await tx.productVariant.findMany({
      where: {
        ...LIVE,
        ...(excludeVariantId === undefined ? {} : { id: { not: excludeVariantId } }),
        OR: [
          ...(skus.length > 0 ? [{ sku: { in: [...skus] } }] : []),
          ...(barcodes.length > 0 ? [{ barcode: { in: [...barcodes] } }] : []),
        ],
      },
      select: { sku: true, barcode: true },
    });
    return {
      skus: rows.map((r) => r.sku).filter((s) => skus.includes(s)),
      barcodes: rows.flatMap((r) =>
        r.barcode !== null && barcodes.includes(r.barcode) ? [r.barcode] : [],
      ),
    };
  }

  liveVariants(tx: Tx, productId: string) {
    return tx.productVariant.findMany({
      where: { productId, ...LIVE },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      select: VARIANT_SELECT,
    });
  }

  // ── Product writes ──

  async create(
    tx: Tx,
    data: ProductData & { id: string },
    relations: {
      routeIds: string[];
      speciesIds: string[];
      diseaseIds: string[];
      ingredients: IngredientInput[];
      variants: (VariantInput & { isDefault: boolean })[];
    },
    actorUserId: string,
  ): Promise<void> {
    await tx.product.create({
      data: {
        ...data,
        createdByUserId: actorUserId,
        updatedByUserId: actorUserId,
        routes: { create: relations.routeIds.map((lookupId) => ({ lookupId })) },
        species: { create: relations.speciesIds.map((lookupId) => ({ lookupId })) },
        diseases: { create: relations.diseaseIds.map((diseaseId) => ({ diseaseId })) },
        ingredients: { create: relations.ingredients.map((ing, i) => this.ingredientData(ing, i)) },
        variants: {
          create: relations.variants.map((v, i) => this.variantData(v, i, actorUserId)),
        },
      },
      select: { id: true },
    });
  }

  async update(
    tx: Tx,
    id: string,
    data: Partial<ProductData>,
    relations: {
      routeIds?: string[];
      speciesIds?: string[];
      diseaseIds?: string[];
      ingredients?: IngredientInput[];
    },
    actorUserId: string,
  ): Promise<void> {
    if (relations.diseaseIds !== undefined) {
      // Links of soft-deleted diseases are history: never touched by a product edit.
      await tx.productDisease.deleteMany({
        where: { productId: id, disease: { deletedAt: null } },
      });
      await tx.productDisease.createMany({
        data: relations.diseaseIds.map((diseaseId) => ({ productId: id, diseaseId })),
      });
    }
    if (relations.routeIds !== undefined) {
      await tx.productRoute.deleteMany({ where: { productId: id } });
      await tx.productRoute.createMany({
        data: relations.routeIds.map((lookupId) => ({ productId: id, lookupId })),
      });
    }
    if (relations.speciesIds !== undefined) {
      await tx.productSpecies.deleteMany({ where: { productId: id } });
      await tx.productSpecies.createMany({
        data: relations.speciesIds.map((lookupId) => ({ productId: id, lookupId })),
      });
    }
    if (relations.ingredients !== undefined) {
      await tx.productIngredient.deleteMany({ where: { productId: id } });
      await tx.productIngredient.createMany({
        data: relations.ingredients.map((ing, i) => ({
          productId: id,
          ...this.ingredientData(ing, i),
        })),
      });
    }
    await tx.product.update({
      where: { id },
      data: { ...data, updatedByUserId: actorUserId, version: { increment: 1 } },
      select: { id: true },
    });
  }

  async touch(tx: Tx, id: string, actorUserId: string, data: Partial<ProductData> = {}) {
    await tx.product.update({
      where: { id },
      data: { ...data, updatedByUserId: actorUserId, version: { increment: 1 } },
      select: { id: true },
    });
  }

  async softDelete(tx: Tx, id: string, actorUserId: string): Promise<void> {
    const now = new Date();
    await tx.productVariant.updateMany({
      where: { productId: id, ...LIVE },
      data: { deletedAt: now, isDefault: false, updatedByUserId: actorUserId },
    });
    await tx.productMedia.updateMany({
      where: { productId: id, ...LIVE },
      data: { deletedAt: now },
    });
    await tx.product.update({
      where: { id },
      data: { deletedAt: now, updatedByUserId: actorUserId, version: { increment: 1 } },
    });
  }

  // ── Variant writes ──

  async createVariant(tx: Tx, productId: string, input: VariantInput, actorUserId: string) {
    return tx.productVariant.create({
      data: { productId, ...this.variantData(input, input.sortOrder ?? 0, actorUserId) },
      select: VARIANT_SELECT,
    });
  }

  async updateVariant(
    tx: Tx,
    id: string,
    data: Prisma.ProductVariantUncheckedUpdateInput,
    actorUserId: string,
  ) {
    return tx.productVariant.update({
      where: { id },
      data: { ...data, updatedByUserId: actorUserId, version: { increment: 1 } },
      select: VARIANT_SELECT,
    });
  }

  async softDeleteVariant(tx: Tx, id: string, actorUserId: string): Promise<void> {
    await tx.productVariant.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        isDefault: false,
        updatedByUserId: actorUserId,
        version: { increment: 1 },
      },
    });
    await tx.productMedia.updateMany({
      where: { variantId: id, ...LIVE },
      data: { deletedAt: new Date() },
    });
  }

  // ── Media writes ──

  async unsetPrimary(tx: Tx, productId: string, exceptId?: string): Promise<void> {
    await tx.productMedia.updateMany({
      where: {
        productId,
        kind: 'IMAGE',
        isPrimary: true,
        ...LIVE,
        ...(exceptId === undefined ? {} : { id: { not: exceptId } }),
      },
      data: { isPrimary: false },
    });
  }

  createMedia(tx: Tx, productId: string, input: Omit<MediaInput, 'reason'>, actorUserId: string) {
    return tx.productMedia.create({
      data: {
        productId,
        variantId: input.variantId ?? null,
        kind: input.kind,
        docType: input.docType ?? null,
        url: input.url,
        mediaId: input.mediaId ?? null,
        title: input.title ?? null,
        sortOrder: input.sortOrder ?? 0,
        isPrimary: input.kind === 'IMAGE' && input.isPrimary === true,
        createdByUserId: actorUserId,
      },
      select: MEDIA_SELECT,
    });
  }

  findMedia(tx: Tx, productId: string, mediaId: string) {
    return tx.productMedia.findFirst({
      where: { id: mediaId, productId, ...LIVE },
      select: MEDIA_SELECT,
    });
  }

  updateMedia(tx: Tx, id: string, data: Prisma.ProductMediaUncheckedUpdateInput) {
    return tx.productMedia.update({ where: { id }, data, select: MEDIA_SELECT });
  }

  async softDeleteMedia(tx: Tx, id: string): Promise<void> {
    await tx.productMedia.update({
      where: { id },
      data: { deletedAt: new Date(), isPrimary: false },
    });
  }

  // ── Admin list ──

  /** Index: products (status, isActive, isFeatured). Master table. */
  async adminStats(): Promise<ProductStats> {
    const rows = await withPrismaErrors(() =>
      this.db.product.groupBy({
        by: ['status', 'isActive', 'isFeatured'],
        where: LIVE,
        _count: { _all: true },
      }),
    );
    const sum = (pick: (r: (typeof rows)[number]) => boolean) =>
      rows.filter(pick).reduce((n, r) => n + r._count._all, 0);
    return {
      total: sum(() => true),
      byStatus: toCounts(rows.map((r) => ({ key: r.status, count: r._count._all }))),
      active: sum((r) => r.isActive),
      featured: sum((r) => r.isFeatured),
    };
  }

  async adminVariants(
    query: VariantListQuery,
    categoryIds: string[] | undefined,
  ): Promise<Paginated<VariantRowRecord>> {
    const q = query.q?.trim();
    const where: Prisma.ProductVariantWhereInput = {
      ...LIVE,
      ...(query.ids === undefined ? {} : { id: { in: query.ids } }),
      ...(query.productId === undefined ? {} : { productId: query.productId }),
      ...(query.isActive === undefined ? {} : { isActive: query.isActive }),
      product: {
        ...LIVE,
        ...(categoryIds === undefined ? {} : { categoryId: { in: categoryIds } }),
        ...(query.brandId === undefined ? {} : { brandId: query.brandId }),
      },
      ...(q === undefined || q === ''
        ? {}
        : {
            OR: [
              { sku: { contains: q.toUpperCase() } },
              { name: { contains: q, mode: 'insensitive' } },
              { product: { name: { contains: q, mode: 'insensitive' } } },
              { product: { productCode: { contains: q.toUpperCase() } } },
            ],
          }),
    };
    const rows = await withPrismaErrors(() =>
      this.db.productVariant.findMany({
        where,
        select: VARIANT_ROW_SELECT,
        orderBy: { id: 'desc' },
        ...cursorArgs(query),
      }),
    );
    return toPage(rows, query.limit);
  }

  async adminList(
    query: AdminListQuery,
    categoryIds: string[] | undefined,
  ): Promise<Paginated<AdminRowRecord>> {
    const q = query.q?.trim();
    const where: Prisma.ProductWhereInput = {
      ...LIVE,
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(categoryIds === undefined ? {} : { categoryId: { in: categoryIds } }),
      ...(query.brandId === undefined ? {} : { brandId: query.brandId }),
      ...(query.isActive === undefined ? {} : { isActive: query.isActive }),
      ...(query.isFeatured === undefined ? {} : { isFeatured: query.isFeatured }),
      ...(query.missingShipping === undefined
        ? {}
        : {
            variants: { [query.missingShipping ? 'some' : 'none']: { ...LIVE, OR: NO_SHIPPING } },
          }),
      ...(q === undefined || q === ''
        ? {}
        : {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { productCode: { contains: q.toUpperCase() } },
              { genericName: { contains: q, mode: 'insensitive' } },
              { variants: { some: { ...LIVE, sku: { contains: q.toUpperCase() } } } },
            ],
          }),
    };
    const rows = await withPrismaErrors(() =>
      this.db.product.findMany({
        where,
        select: ADMIN_ROW_SELECT,
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        ...cursorArgs(query),
      }),
    );
    return toPage(rows, query.limit);
  }

  // ── Storefront ──

  /** Full-text + trigram candidates, best first (capped). */
  async searchCandidates(q: string, limit = 500): Promise<string[]> {
    const rows = await withPrismaErrors(
      () =>
        this.db.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "products"
        WHERE "deletedAt" IS NULL AND "status" = 'PUBLISHED' AND "isActive"
          AND ("searchVector" @@ plainto_tsquery('simple', ${q})
               OR "searchText" ILIKE ${`%${q.toLowerCase()}%`}
               OR similarity("searchText", ${q.toLowerCase()}) > 0.2)
        ORDER BY ts_rank("searchVector", plainto_tsquery('simple', ${q})) DESC,
                 similarity("searchText", ${q.toLowerCase()}) DESC, "id"
        LIMIT ${limit}`,
    );
    return rows.map((r) => r.id);
  }

  storefrontWhere(f: StorefrontFilter): Prisma.ProductWhereInput {
    const and: Prisma.ProductWhereInput[] = [];
    if (f.minPrice !== undefined) and.push({ maxPrice: { gte: f.minPrice } });
    if (f.maxPrice !== undefined) and.push({ minPrice: { lte: f.maxPrice } });
    if (f.minRating !== undefined) and.push({ ratingAvg: { gte: f.minRating } });
    for (const attr of f.attrs) {
      and.push({
        OR: attr.values.map((value) =>
          attr.multi
            ? { attributes: { path: [attr.key], array_contains: [value] } }
            : { attributes: { path: [attr.key], equals: value } },
        ),
      });
    }
    return {
      ...LIVE,
      status: 'PUBLISHED',
      isActive: true,
      ...(f.ids === undefined ? {} : { id: { in: f.ids } }),
      ...(f.categoryIds === undefined ? {} : { categoryId: { in: f.categoryIds } }),
      ...(f.brandIds === undefined ? {} : { brandId: { in: f.brandIds } }),
      ...(f.dosageForm === undefined ? {} : { dosageForm: { code: f.dosageForm } }),
      ...(f.species === undefined
        ? {}
        : { species: { some: { lookup: { code: { in: f.species } } } } }),
      ...(f.route === undefined ? {} : { routes: { some: { lookup: { code: { in: f.route } } } } }),
      ...(f.diseaseIds === undefined
        ? {}
        : {
            diseases: {
              some: {
                diseaseId: { in: f.diseaseIds },
                disease: { deletedAt: null, isActive: true },
              },
            },
          }),
      ...(f.flockStages === undefined ? {} : { productionStages: { hasSome: f.flockStages } }),
      ...(f.isPrescriptionRequired === undefined
        ? {}
        : { isPrescriptionRequired: f.isPrescriptionRequired }),
      ...(f.temperatureClass === undefined
        ? {}
        : { temperatureClass: f.temperatureClass as Prisma.EnumTemperatureClassFilter['equals'] }),
      ...(f.isFeatured === undefined ? {} : { isFeatured: f.isFeatured }),
      variants: {
        some: {
          ...LIVE,
          isActive: true,
          ...(f.inStock !== true
            ? {}
            : f.nodeId === undefined
              ? { availability: { inStock: true } }
              : { nodeAvailability: { some: { nodeId: f.nodeId, inStock: true } } }),
        },
      },
      ...(and.length === 0 ? {} : { AND: and }),
    };
  }

  /** Ids matching `where`, in `sort` order (relevance order comes from the caller). */
  async storefrontIds(
    where: Prisma.ProductWhereInput,
    sort: PublicSort,
    max = 2_000,
  ): Promise<string[]> {
    const nullsLast = (dir: 'asc' | 'desc') => ({ sort: dir, nulls: 'last' as const });
    const orderBy: Prisma.ProductOrderByWithRelationInput[] =
      sort === 'name'
        ? [{ name: 'asc' }]
        : sort === 'price_asc'
          ? [{ minPrice: nullsLast('asc') }]
          : sort === 'price_desc'
            ? [{ maxPrice: nullsLast('desc') }]
            : sort === 'discount'
              ? [{ maxDiscountPercent: nullsLast('desc') }]
              : sort === 'newest'
                ? [{ publishedAt: nullsLast('desc') }]
                : sort === 'rating'
                  ? [{ ratingAvg: nullsLast('desc') }, { ratingCount: 'desc' as const }]
                  : sort === 'shelf_life'
                    ? [{ shelfLifeMonths: nullsLast('desc') }]
                    : [{ isFeatured: 'desc' }, { name: 'asc' }];
    const rows = await withPrismaErrors(() =>
      this.db.product.findMany({
        where,
        select: { id: true },
        orderBy: [...orderBy, { id: 'asc' }],
        take: max,
      }),
    );
    return rows.map((r) => r.id);
  }

  cards(ids: readonly string[]): Promise<CardRecord[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.product.findMany({ where: { id: { in: [...ids] } }, select: CARD_SELECT }),
    );
  }

  /** D-73 ads: live PUBLISHED cards of some brands, newest first (index on brandId). */
  async brandCards(
    brandIds: readonly string[],
    page: { cursor?: string; limit: number },
    ids?: readonly string[],
  ) {
    const rows = await withPrismaErrors(() =>
      this.db.product.findMany({
        where: {
          ...LIVE,
          status: 'PUBLISHED',
          isActive: true,
          brandId: { in: [...brandIds] },
          ...(ids === undefined ? {} : { id: { in: [...ids] } }),
        },
        select: CARD_SELECT,
        orderBy: { id: 'desc' },
        ...cursorArgs(page),
      }),
    );
    return toPage(rows, page.limit);
  }

  /** Cards + visibility flags for any ids (internal: wishlist hydration); deleted rows included. */
  internalCards(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.product.findMany({
        where: { id: { in: [...ids] } },
        select: { ...CARD_SELECT, status: true, isActive: true, deletedAt: true },
      }),
    );
  }

  /**
   * Brand counts and price range for the filter UI. Each takes its own `where` so a facet can
   * ignore its own selection (brand counts without the brand filter, range without the price one).
   */
  async facets(brandWhere: Prisma.ProductWhereInput, priceWhere: Prisma.ProductWhereInput) {
    const [brands, range] = await Promise.all([
      this.db.product.groupBy({
        by: ['brandId', 'brandName'],
        where: brandWhere,
        _count: { _all: true },
      }),
      this.db.product.aggregate({
        where: priceWhere,
        _min: { minPrice: true },
        _max: { maxPrice: true },
      }),
    ]);
    return { brands, minPrice: range._min.minPrice, maxPrice: range._max.maxPrice };
  }

  /** Number of products matching `where` ("Show X products"). */
  count(where: Prisma.ProductWhereInput): Promise<number> {
    return withPrismaErrors(() => this.db.product.count({ where }));
  }

  /** Products matching `where` per species lookup code (species facet). */
  async speciesCounts(where: Prisma.ProductWhereInput): Promise<Map<string, number>> {
    const rows = await withPrismaErrors(() =>
      this.db.productSpecies.groupBy({
        by: ['lookupId'],
        where: { product: where },
        _count: { _all: true },
      }),
    );
    if (rows.length === 0) return new Map();
    const lookups = await withPrismaErrors(() =>
      this.db.productLookup.findMany({
        where: { id: { in: rows.map((r) => r.lookupId) } },
        select: { id: true, code: true },
      }),
    );
    const codeOf = new Map(lookups.map((l) => [l.id, l.code]));
    return new Map(
      rows.flatMap((r) => {
        const code = codeOf.get(r.lookupId);
        return code === undefined ? [] : [[code, r._count._all] as const];
      }),
    );
  }

  /** Visible products sharing the same ingredient set (other brands first). */
  async alternatives(productId: string, names: readonly string[], limit = 10): Promise<string[]> {
    if (names.length === 0) return [];
    const lower = names.map((n) => n.toLowerCase());
    const rows = await withPrismaErrors(
      () =>
        this.db.$queryRaw<{ productId: string }[]>`
        SELECT i."productId" FROM "product_ingredients" i
        JOIN "products" p ON p."id" = i."productId"
        WHERE p."deletedAt" IS NULL AND p."status" = 'PUBLISHED' AND p."isActive"
          AND p."id" <> ${productId}::uuid
        GROUP BY i."productId"
        HAVING array_agg(DISTINCT lower(i."name") ORDER BY lower(i."name")) = ${[...new Set(lower)].sort()}::text[]
        LIMIT ${limit}`,
    );
    return rows.map((r) => r.productId);
  }

  // ── Projections & events ──

  variantExists(tx: Tx, variantId: string): Promise<{ productId: string } | null> {
    return tx.productVariant.findUnique({ where: { id: variantId }, select: { productId: true } });
  }

  /** Upsert guarded by the producer sequence: an older event never overwrites a newer one. */
  async upsertPrice(
    tx: Tx,
    variantId: string,
    data: { sellingPrice: string; currency: string; effectiveFrom: Date; sourceEventId: string },
    sequence: number,
  ): Promise<boolean> {
    const changed = await tx.$executeRaw`
      INSERT INTO "variant_price_projections"
        ("variantId", "sellingPrice", "currency", "effectiveFrom", "sourceEventId", "sourceVersion", "updatedAt")
      VALUES (${variantId}::uuid, ${data.sellingPrice}::numeric, ${data.currency}, ${data.effectiveFrom},
              ${data.sourceEventId}::uuid, ${sequence}, now())
      ON CONFLICT ("variantId") DO UPDATE SET
        "sellingPrice" = EXCLUDED."sellingPrice", "currency" = EXCLUDED."currency",
        "effectiveFrom" = EXCLUDED."effectiveFrom", "sourceEventId" = EXCLUDED."sourceEventId",
        "sourceVersion" = EXCLUDED."sourceVersion", "updatedAt" = now()
      WHERE "variant_price_projections"."sourceVersion" < EXCLUDED."sourceVersion"`;
    return changed === 1;
  }

  /** Version of the current price (null = never priced). Call with the product row locked. */
  async priceVersion(tx: Tx, variantId: string): Promise<number | null> {
    const row = await tx.variantPriceProjection.findUnique({
      where: { variantId },
      select: { sourceVersion: true },
    });
    return row === null ? null : Number(row.sourceVersion);
  }

  async upsertAvailability(
    tx: Tx,
    variantId: string,
    data: { availableQty: number; inStock: boolean; lowStock: boolean },
    sequence: number,
  ): Promise<boolean> {
    const changed = await tx.$executeRaw`
      INSERT INTO "variant_availability"
        ("variantId", "availableQty", "inStock", "lowStock", "sourceVersion", "updatedAt")
      VALUES (${variantId}::uuid, ${data.availableQty}, ${data.inStock}, ${data.lowStock}, ${sequence}, now())
      ON CONFLICT ("variantId") DO UPDATE SET
        "availableQty" = EXCLUDED."availableQty", "inStock" = EXCLUDED."inStock",
        "lowStock" = EXCLUDED."lowStock", "sourceVersion" = EXCLUDED."sourceVersion", "updatedAt" = now()
      WHERE "variant_availability"."sourceVersion" < EXCLUDED."sourceVersion"`;
    return changed === 1;
  }

  /** Per-node stock of one variant = exactly `rows` (call only after upsertAvailability won). */
  async replaceNodeAvailability(
    tx: Tx,
    variantId: string,
    rows: readonly { nodeId: string; availableQty: number; inStock: boolean }[],
    sequence: number,
  ): Promise<void> {
    await tx.variantNodeAvailability.deleteMany({ where: { variantId } });
    if (rows.length === 0) return;
    await tx.variantNodeAvailability.createMany({
      data: rows.map((r) => ({
        variantId,
        nodeId: r.nodeId,
        availableQty: r.availableQty,
        inStock: r.inStock,
        sourceVersion: BigInt(sequence),
      })),
    });
  }

  /** Active variants' MRP + projected selling price (for the product price summary). */
  pricedVariants(tx: Tx, productId: string) {
    return tx.productVariant.findMany({
      where: { productId, ...LIVE, isActive: true },
      select: { mrp: true, price: { select: { sellingPrice: true } } },
    });
  }

  async setPriceSummary(
    tx: Tx,
    productId: string,
    s: { minPrice: string | null; maxPrice: string | null; maxDiscountPercent: string | null },
  ): Promise<void> {
    await tx.product.update({ where: { id: productId }, data: s, select: { id: true } });
  }

  /** Denormalised published rating (reviews feature, same transaction as the review change). */
  async setRating(
    tx: Tx,
    productId: string,
    rating: { ratingAvg: string | null; ratingCount: number },
  ): Promise<void> {
    await tx.product.update({ where: { id: productId }, data: rating, select: { id: true } });
  }

  /** Minimal live product facts for the reviews feature, by id or slug (null = missing or deleted). */
  reviewTarget(ref: { id: string } | { slug: string }) {
    return withPrismaErrors(() =>
      this.db.product.findFirst({
        where: { ...ref, ...LIVE },
        select: { id: true, name: true, slug: true, status: true, isActive: true },
      }),
    );
  }

  /** id → name/slug for admin review lists (deleted products included). */
  productNames(ids: readonly string[]) {
    return withPrismaErrors(() =>
      this.db.product.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, name: true, slug: true },
      }),
    );
  }

  productsOfBrand(tx: Tx, brandId: string) {
    return tx.product.findMany({
      where: { brandId, ...LIVE },
      select: {
        id: true,
        slug: true,
        name: true,
        genericName: true,
        productCode: true,
        manufacturerName: true,
        tags: true,
        ingredients: { select: { name: true } },
      },
    });
  }

  async setSearchFields(
    tx: Tx,
    id: string,
    data: { brandName?: string; searchText: string },
  ): Promise<void> {
    await tx.product.update({ where: { id }, data, select: { id: true } });
  }

  /**
   * D-63: live variants of products with the same first active (name + strength + unit) and the
   * same dosage form as this variant's product (the caller compares the full active set).
   */
  async equivalentCandidates(variantId: string) {
    const v = await this.db.productVariant.findUnique({
      where: { id: variantId },
      select: {
        product: {
          select: {
            id: true,
            dosageFormId: true,
            ingredients: {
              orderBy: { sortOrder: 'asc' },
              select: { name: true, strength: true, unitId: true },
            },
          },
        },
      },
    });
    const first = v?.product.ingredients[0];
    if (v === null || first === undefined) return { source: null, candidates: [] };
    const candidates = await this.db.product.findMany({
      where: {
        deletedAt: null,
        dosageFormId: v.product.dosageFormId,
        ingredients: {
          some: {
            name: { equals: first.name, mode: 'insensitive' },
            strength: first.strength,
            unitId: first.unitId,
          },
        },
      },
      select: {
        id: true,
        ingredients: {
          orderBy: { sortOrder: 'asc' },
          select: { name: true, strength: true, unitId: true },
        },
        variants: { where: { isActive: true, deletedAt: null }, select: { id: true } },
      },
      take: 50,
    });
    return { source: v.product, candidates };
  }

  /** Clinical facts of variants for vet-service prescriptions (D-63; internal API). */
  /** D-81: live variants of published products that have actives (the vet medicine list). */
  clinicalCatalogIds(after: string | undefined, take: number) {
    return withPrismaErrors(() =>
      this.db.productVariant.findMany({
        where: {
          isActive: true,
          deletedAt: null,
          ...(after === undefined ? {} : { id: { gt: after } }),
          product: {
            status: 'PUBLISHED',
            isActive: true,
            deletedAt: null,
            ingredients: { some: {} },
          },
        },
        orderBy: { id: 'asc' },
        take,
        select: { id: true },
      }),
    );
  }

  clinicalFacts(ids: readonly string[]) {
    return withPrismaErrors(() =>
      this.db.productVariant.findMany({
        where: { id: { in: [...ids] } },
        select: {
          id: true,
          productId: true,
          name: true,
          packSize: true,
          packUnit: { select: { code: true } },
          isActive: true,
          deletedAt: true,
          media: {
            where: { kind: 'IMAGE' },
            orderBy: { sortOrder: 'asc' },
            take: 1,
            select: { url: true },
          },
          product: {
            select: {
              name: true,
              genericName: true,
              manufacturerName: true,
              withdrawalMeatDays: true,
              withdrawalEggDays: true,
              isAntimicrobial: true,
              isPrescriptionRequired: true,
              dosageForm: { select: { code: true } },
              routes: { select: { lookup: { select: { code: true } } } },
              species: { select: { lookup: { select: { code: true } } } },
              ingredients: {
                orderBy: { sortOrder: 'asc' },
                select: {
                  name: true,
                  strength: true,
                  perQuantity: true,
                  unit: { select: { code: true } },
                  perUnit: { select: { code: true } },
                },
              },
              media: {
                where: { kind: 'IMAGE', variantId: null },
                orderBy: { sortOrder: 'asc' },
                take: 1,
                select: { url: true },
              },
            },
          },
        },
      }),
    );
  }

  /** Variant facts for inventory / order / logistics (internal API). */
  variantFacts(ids: readonly string[]) {
    return withPrismaErrors(() =>
      this.db.productVariant.findMany({
        where: { id: { in: [...ids] } },
        select: {
          id: true,
          productId: true,
          sku: true,
          barcode: true,
          name: true,
          packSize: true,
          packUnit: { select: { code: true } },
          isActive: true,
          deletedAt: true,
          version: true,
          hsnCode: true,
          gstRate: true,
          weightGrams: true,
          mrp: true,
          lengthMm: true,
          widthMm: true,
          heightMm: true,
          minOrderQty: true,
          maxOrderQty: true,
          product: {
            select: {
              categoryId: true,
              brandId: true,
              name: true,
              manufacturerName: true,
              isPrescriptionRequired: true,
              temperatureClass: true,
              shelfLifeMonths: true,
              hsnCode: true,
              gstRate: true,
            },
          },
        },
      }),
    );
  }

  /** D-84 accounting feed: every variant with its tax facts, in change order. */
  async accounting(after: FeedPosition, limit: number) {
    const rows = await this.db.productVariant.findMany({
      where: feedWhere(after),
      orderBy: FEED_ORDER,
      take: limit,
      select: {
        id: true,
        productId: true,
        sku: true,
        name: true,
        hsnCode: true,
        gstRate: true,
        uqc: true,
        isActive: true,
        deletedAt: true,
        updatedAt: true,
        product: { select: { name: true, hsnCode: true, gstRate: true } },
      },
    });
    return rows.map(({ product, ...v }) => ({
      ...v,
      name: `${product.name} ${v.name}`,
      hsnCode: v.hsnCode ?? product.hsnCode,
      gstRateBp: Math.round(Number(v.gstRate ?? product.gstRate) * 100),
      active: v.isActive && v.deletedAt === null,
    }));
  }

  // ── Mapping helpers ──

  private ingredientData(ing: IngredientInput, index: number) {
    return {
      name: ing.name,
      strength: ing.strength,
      unitId: ing.unitId,
      perQuantity: ing.perQuantity ?? null,
      perUnitId: ing.perUnitId ?? null,
      sortOrder: index,
    };
  }

  private variantData(v: VariantInput, index: number, actorUserId: string) {
    return {
      sku: v.sku,
      barcode: v.barcode ?? null,
      name: v.name,
      packSize: v.packSize,
      packUnitId: v.packUnitId,
      unitsPerPack: v.unitsPerPack ?? 1,
      mrp: v.mrp,
      minOrderQty: v.minOrderQty ?? 1,
      maxOrderQty: v.maxOrderQty ?? null,
      isB2cEligible: v.isB2cEligible ?? false,
      weightGrams: v.weightGrams ?? null,
      lengthMm: v.lengthMm ?? null,
      widthMm: v.widthMm ?? null,
      heightMm: v.heightMm ?? null,
      hsnCode: v.hsnCode ?? null,
      gstRate: v.gstRate ?? null,
      uqc: v.uqc ?? null,
      isDefault: v.isDefault === true,
      isActive: v.isActive ?? true,
      sortOrder: v.sortOrder ?? index * 10,
      createdByUserId: actorUserId,
      updatedByUserId: actorUserId,
    };
  }

  /** For status transitions. */
  async setStatus(
    tx: Tx,
    id: string,
    status: ProductStatus,
    extra: Partial<ProductData>,
    actorUserId: string,
  ): Promise<void> {
    await this.touch(tx, id, actorUserId, { ...extra, status });
  }
}
