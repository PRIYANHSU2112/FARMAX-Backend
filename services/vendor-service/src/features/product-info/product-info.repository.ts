import { type Tx, cursorArgs } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type UploadRow = Omit<Prisma.VndProductInfoUploadGetPayload<object>, 'raw'>;
export type InfoRow = Prisma.VndProductInfoRowGetPayload<object>;

export interface UploadQuery {
  vendorId?: string;
  status?: string;
  /** Only uploads with GOOD rows not decided yet (the staff queue). */
  pending?: boolean;
  cursor?: string;
  limit: number;
}

const NO_RAW = { raw: false } as const;

/** The only place that touches vendor_product_info_uploads / _rows. */
export class ProductInfoRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  createUpload(tx: Tx, data: Prisma.VndProductInfoUploadUncheckedCreateInput): Promise<UploadRow> {
    return tx.vndProductInfoUpload.create({ data, omit: NO_RAW });
  }

  upload(id: string, vendorId?: string): Promise<UploadRow | null> {
    return this.db.vndProductInfoUpload.findFirst({ where: { id, ...(vendorId === undefined ? {} : { vendorId }) }, omit: NO_RAW });
  }

  /** The upload with its bytes, locked, while still VALIDATING (null = already parsed or gone). */
  async claimForParse(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT "id" FROM "vendor_product_info_uploads" WHERE "id" = ${id}::uuid AND "status" = 'VALIDATING' FOR UPDATE SKIP LOCKED`,
    );
    if (rows.length === 0) return null;
    return tx.vndProductInfoUpload.findUnique({ where: { id } });
  }

  /** VALIDATING uploads older than `before` (the sweeper parses them when the job was lost). */
  async stuck(before: Date): Promise<string[]> {
    const rows = await this.db.vndProductInfoUpload.findMany({ where: { status: 'VALIDATING', createdAt: { lt: before } }, select: { id: true }, orderBy: { createdAt: 'asc' }, take: 20 });
    return rows.map((r) => r.id);
  }

  async lockUpload(tx: Tx, id: string): Promise<UploadRow | null> {
    await tx.$queryRaw(Prisma.sql`SELECT 1 FROM "vendor_product_info_uploads" WHERE "id" = ${id}::uuid FOR UPDATE`);
    return tx.vndProductInfoUpload.findUnique({ where: { id }, omit: NO_RAW });
  }

  updateUpload(tx: Tx, id: string, data: Prisma.VndProductInfoUploadUncheckedUpdateInput): Promise<UploadRow> {
    return tx.vndProductInfoUpload.update({ where: { id }, data: { ...data, version: { increment: 1 } }, omit: NO_RAW });
  }

  uploads(q: UploadQuery): Promise<UploadRow[]> {
    return this.db.vndProductInfoUpload.findMany({
      where: {
        ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.pending === true ? { rowsGood: { gt: 0 } } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      omit: NO_RAW,
      ...cursorArgs(q),
    });
  }

  insertRows(tx: Tx, rows: Prisma.VndProductInfoRowCreateManyInput[]) {
    return tx.vndProductInfoRow.createMany({ data: rows });
  }

  rows(uploadId: string): Promise<InfoRow[]> {
    return this.db.vndProductInfoRow.findMany({ where: { uploadId }, orderBy: { rowNo: 'asc' }, take: 2000 });
  }

  async lockRow(tx: Tx, id: string): Promise<InfoRow | null> {
    await tx.$queryRaw(Prisma.sql`SELECT 1 FROM "vendor_product_info_rows" WHERE "id" = ${id}::uuid FOR UPDATE`);
    return tx.vndProductInfoRow.findUnique({ where: { id } });
  }

  updateRow(tx: Tx, id: string, data: Prisma.VndProductInfoRowUncheckedUpdateInput): Promise<InfoRow> {
    return tx.vndProductInfoRow.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  /** Every GOOD row of an upload → APPROVED in one statement; returns how many. */
  async approveGood(tx: Tx, uploadId: string, by: string, note: string): Promise<number> {
    const r = await tx.vndProductInfoRow.updateMany({
      where: { uploadId, state: 'GOOD' },
      data: { state: 'APPROVED', decidedBy: by, decidedAt: new Date(), decisionNote: note, version: { increment: 1 } },
    });
    return r.count;
  }

  /** Row counts by state, written back on the upload (one source of truth for the list). */
  async recount(tx: Tx, uploadId: string): Promise<Record<'rowsGood' | 'rowsWaiting' | 'rowsApproved' | 'rowsRejected', number>> {
    const groups = await tx.vndProductInfoRow.groupBy({ by: ['state'], where: { uploadId }, _count: { _all: true } });
    const n = (s: string) => groups.find((g) => g.state === s)?._count._all ?? 0;
    return { rowsGood: n('GOOD'), rowsWaiting: n('WAITING'), rowsApproved: n('APPROVED'), rowsRejected: n('REJECTED') };
  }
}
