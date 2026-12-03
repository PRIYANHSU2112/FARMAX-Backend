import { readSnapshot } from '@farmx/database';
import type { DiseaseSearchDocV1, ProductSearchDocV1, SearchDocsPage } from '@farmx/infra/search';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

/** `?ids=` (≤ 100) or `?after=&limit=` (reindex paging). */
export interface SearchDocsQuery {
  kind: 'product' | 'disease';
  ids?: string[];
  after?: string;
  limit: number;
}

const PRODUCT_SELECT = {
  id: true,
  productCode: true,
  slug: true,
  name: true,
  genericName: true,
  shortDescription: true,
  description: true,
  indications: true,
  brandId: true,
  brandName: true,
  categoryId: true,
  manufacturerName: true,
  tags: true,
  drugSchedule: true,
  drugLicenseNo: true,
  isPrescriptionRequired: true,
  status: true,
  isActive: true,
  deletedAt: true,
  minPrice: true,
  maxPrice: true,
  ratingAvg: true,
  ratingCount: true,
  ingredients: { select: { name: true }, orderBy: { sortOrder: 'asc' } },
  diseases: { select: { disease: { select: { id: true, name: true, deletedAt: true } } } },
  variants: {
    where: { deletedAt: null },
    select: { id: true, sku: true, barcode: true, name: true, isActive: true },
    orderBy: { sortOrder: 'asc' },
  },
  media: {
    where: { deletedAt: null, kind: 'IMAGE' },
    select: { url: true },
    orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }],
    take: 1,
  },
} satisfies Prisma.ProductSelect;

/**
 * D-66 `GET /internal/products/search-docs` (search-service hydration). One REPEATABLE READ
 * snapshot per call; `asOf` versions every doc and delete. Deleted = soft-deleted or missing;
 * DRAFT / SUSPENDED / inactive products stay with `isPublic=false` (staff still find them).
 */
export class ProductsSearchRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  page(query: SearchDocsQuery) {
    return query.kind === 'product' ? this.products(query) : this.diseases(query);
  }

  private async products(query: SearchDocsQuery): Promise<SearchDocsPage<ProductSearchDocV1>> {
    const { asOf, result } = await readSnapshot(this.db, (tx) =>
      tx.product.findMany({
        where: where(query),
        orderBy: { id: 'asc' },
        ...(query.ids === undefined ? { take: query.limit + 1 } : {}),
        select: PRODUCT_SELECT,
      }),
    );
    const rows = query.ids === undefined ? result.slice(0, query.limit) : result;
    const live = rows.filter((p) => p.deletedAt === null);
    const money = (v: { toFixed: (n: number) => string } | null) =>
      v === null ? null : v.toFixed(2);
    return {
      asOf,
      docs: live.map((p) => ({
        id: p.id,
        productCode: p.productCode,
        slug: p.slug,
        name: p.name,
        genericName: p.genericName,
        shortDescription: p.shortDescription,
        description: p.description,
        indications: p.indications,
        brandId: p.brandId,
        brandName: p.brandName,
        categoryId: p.categoryId,
        manufacturerName: p.manufacturerName,
        tags: p.tags,
        ingredients: p.ingredients.map((i) => i.name),
        diseases: p.diseases
          .map((d) => d.disease)
          .filter((d) => d.deletedAt === null)
          .map((d) => ({ id: d.id, name: d.name })),
        drugSchedule: p.drugSchedule,
        // A non-OTC schedule or a drug licence makes it a medicine (search facet).
        isMedicine: p.drugSchedule !== 'OTC' || (p.drugLicenseNo ?? '').trim() !== '',
        isPrescriptionRequired: p.isPrescriptionRequired,
        status: p.status,
        isActive: p.isActive,
        isPublic: p.status === 'PUBLISHED' && p.isActive,
        variants: p.variants,
        imageUrl: p.media[0]?.url ?? null,
        minPrice: money(p.minPrice),
        maxPrice: money(p.maxPrice),
        ratingAvg: money(p.ratingAvg),
        ratingCount: p.ratingCount,
      })),
      deleted: gone(query, live),
      nextAfter: next(query, result.length, rows),
    };
  }

  private async diseases(query: SearchDocsQuery): Promise<SearchDocsPage<DiseaseSearchDocV1>> {
    const { asOf, result } = await readSnapshot(this.db, (tx) =>
      tx.disease.findMany({
        where: where(query),
        orderBy: { id: 'asc' },
        ...(query.ids === undefined ? { take: query.limit + 1 } : {}),
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          iconUrl: true,
          isActive: true,
          deletedAt: true,
        },
      }),
    );
    const rows = query.ids === undefined ? result.slice(0, query.limit) : result;
    const live = rows.filter((d) => d.deletedAt === null);
    return {
      asOf,
      docs: live.map((d) => ({
        id: d.id,
        name: d.name,
        slug: d.slug,
        description: d.description,
        iconUrl: d.iconUrl,
        isActive: d.isActive,
        isPublic: d.isActive,
      })),
      deleted: gone(query, live),
      nextAfter: next(query, result.length, rows),
    };
  }
}

/** Ids → those rows (soft-deleted ones too, to report them); paging → live rows after the cursor. */
const where = (query: SearchDocsQuery) =>
  query.ids !== undefined
    ? { id: { in: query.ids } }
    : { deletedAt: null, ...(query.after === undefined ? {} : { id: { gt: query.after } }) };

/** Requested ids that are soft-deleted or missing. */
const gone = (query: SearchDocsQuery, live: readonly { id: string }[]): string[] => {
  if (query.ids === undefined) return [];
  const present = new Set(live.map((r) => r.id));
  return query.ids.filter((id) => !present.has(id));
};

const next = (query: SearchDocsQuery, fetched: number, rows: readonly { id: string }[]) =>
  query.ids === undefined && fetched > query.limit ? (rows.at(-1)?.id ?? null) : null;
