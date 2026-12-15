import { type Tx, cursorArgs } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type CheckRow = Prisma.VndCatalogueCheckGetPayload<object>;
export type CorrectionRow = Prisma.VndCatalogueCorrectionGetPayload<object>;

export interface CorrectionQuery {
  status?: string;
  vendorId?: string;
  cursor?: string;
  limit: number;
}

/** The only place that touches vendor_catalogue_checks / _corrections. */
export class CatalogueRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  /** Revision state of every item this vendor checked (for the list). */
  checks(vendorId: string) {
    return this.db.vndCatalogueCheck.findMany({ where: { vendorId }, select: { variantId: true, verifiedRev: true, waivedRev: true }, take: 10_000 });
  }

  check(vendorId: string, variantId: string): Promise<CheckRow | null> {
    return this.db.vndCatalogueCheck.findUnique({ where: { vendorId_variantId: { vendorId, variantId } } });
  }

  /** The check row, created empty on first use, locked for this transaction (serialises verify vs correction). */
  async lockCheck(tx: Tx, vendorId: string, variantId: string): Promise<CheckRow> {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "vendor_catalogue_checks" ("vendorId", "variantId", "fields", "version", "updatedAt")
      VALUES (${vendorId}::uuid, ${variantId}::uuid, '{}', 0, now()) ON CONFLICT DO NOTHING`);
    await tx.$queryRaw(Prisma.sql`SELECT 1 FROM "vendor_catalogue_checks" WHERE "vendorId" = ${vendorId}::uuid AND "variantId" = ${variantId}::uuid FOR UPDATE`);
    return tx.vndCatalogueCheck.findUniqueOrThrow({ where: { vendorId_variantId: { vendorId, variantId } } });
  }

  updateCheck(tx: Tx, vendorId: string, variantId: string, data: Prisma.VndCatalogueCheckUncheckedUpdateInput): Promise<CheckRow> {
    return tx.vndCatalogueCheck.update({ where: { vendorId_variantId: { vendorId, variantId } }, data: { ...data, version: { increment: 1 } } });
  }

  /** Open corrections per item of one vendor. */
  async openCounts(vendorId: string): Promise<Map<string, number>> {
    const groups = await this.db.vndCatalogueCorrection.groupBy({ by: ['variantId'], where: { vendorId, status: 'OPEN' }, _count: { _all: true } });
    return new Map(groups.map((g) => [g.variantId, g._count._all]));
  }

  openCount(tx: Tx, vendorId: string, variantId: string, fieldKey?: string): Promise<number> {
    return tx.vndCatalogueCorrection.count({ where: { vendorId, variantId, status: 'OPEN', ...(fieldKey === undefined ? {} : { fieldKey }) } });
  }

  createCorrection(tx: Tx, data: Prisma.VndCatalogueCorrectionUncheckedCreateInput): Promise<CorrectionRow> {
    return tx.vndCatalogueCorrection.create({ data });
  }

  corrections(vendorId: string, variantId: string): Promise<CorrectionRow[]> {
    return this.db.vndCatalogueCorrection.findMany({ where: { vendorId, variantId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 });
  }

  correction(id: string): Promise<CorrectionRow | null> {
    return this.db.vndCatalogueCorrection.findUnique({ where: { id } });
  }

  async lockCorrection(tx: Tx, id: string): Promise<CorrectionRow | null> {
    await tx.$queryRaw(Prisma.sql`SELECT 1 FROM "vendor_catalogue_corrections" WHERE "id" = ${id}::uuid FOR UPDATE`);
    return tx.vndCatalogueCorrection.findUnique({ where: { id } });
  }

  updateCorrection(tx: Tx, id: string, data: Prisma.VndCatalogueCorrectionUncheckedUpdateInput): Promise<CorrectionRow> {
    return tx.vndCatalogueCorrection.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  adminCorrections(q: CorrectionQuery): Promise<CorrectionRow[]> {
    return this.db.vndCatalogueCorrection.findMany({
      where: { ...(q.status === undefined ? {} : { status: q.status }), ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...cursorArgs(q),
    });
  }
}
