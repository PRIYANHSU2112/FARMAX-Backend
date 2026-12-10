import { ConflictError } from '@farmx/common/errors';
import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

type Db = Cradle['db'];
type Scope = 'ALL' | readonly string[];

export type ConsignmentRow = Prisma.WmsLabelConsignmentGetPayload<object>;
export type JobRow = Prisma.WmsLabelJobGetPayload<object>;
export type LabelRow = Prisma.WmsLabelGetPayload<object>;
export type PrintJobRow = Prisma.WmsLabelPrintJobGetPayload<object>;
export type ScanRow = Prisma.WmsLabelScanGetPayload<object>;
export type BarcodeMapRow = Prisma.WmsBarcodeMapGetPayload<object>;
export type QueueStatus = 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'VOID';

const inScope = (scope: Scope, warehouseId?: string) =>
  warehouseId !== undefined ? { warehouseId } : scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } };

const isUnique = (e: unknown, target?: string) =>
  e instanceof Prisma.PrismaClientKnownRequestError &&
  e.code === 'P2002' &&
  (target === undefined || JSON.stringify(e.meta ?? {}).includes(target));

/** D-74 W7 labels: own tables only (queue, jobs, parent labels, print jobs, scans, barcode maps). */
export class LabelsRepository {
  private readonly db: Db;

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  // ── queue (one row per CN) ──

  async createConsignment(tx: Tx, data: Prisma.WmsLabelConsignmentUncheckedCreateInput): Promise<void> {
    await tx.wmsLabelConsignment.upsert({ where: { receiptId: data.receiptId }, create: data, update: {}, select: { receiptId: true } });
  }

  consignment(receiptId: string, tx?: Tx): Promise<ConsignmentRow | null> {
    return (tx ?? this.db).wmsLabelConsignment.findUnique({ where: { receiptId } });
  }

  async lockConsignment(tx: Tx, receiptId: string): Promise<ConsignmentRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_label_consignments" WHERE "receiptId" = ${receiptId}::uuid FOR UPDATE`;
    return tx.wmsLabelConsignment.findUnique({ where: { receiptId } });
  }

  async updateConsignment(tx: Tx, receiptId: string, data: Prisma.WmsLabelConsignmentUncheckedUpdateInput): Promise<void> {
    await tx.wmsLabelConsignment.update({ where: { receiptId }, data: { ...data, version: { increment: 1 } }, select: { receiptId: true } });
  }

  async voidConsignments(tx: Tx, receiptIds: readonly string[]): Promise<void> {
    if (receiptIds.length === 0) return;
    await tx.wmsLabelConsignment.updateMany({ where: { receiptId: { in: [...receiptIds] } }, data: { status: 'VOID', version: { increment: 1 } } });
  }

  listConsignments(
    scope: Scope,
    f: {
      warehouseId?: string;
      statuses: readonly QueueStatus[];
      q?: string;
      vendorId?: string;
      variantId?: string;
      from?: Date;
      to?: Date;
      after?: [string, string];
      limit: number;
    },
  ): Promise<ConsignmentRow[]> {
    const q = f.q?.trim().toUpperCase();
    return withPrismaErrors(() =>
      this.db.wmsLabelConsignment.findMany({
        where: {
          ...inScope(scope, f.warehouseId),
          status: { in: [...f.statuses] },
          ...(q === undefined || q === '' ? {} : { OR: [{ cnNo: { startsWith: q } }, { poNo: { startsWith: q } }] }),
          ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
          ...(f.variantId === undefined ? {} : { variantIds: { has: f.variantId } }),
          ...(f.from === undefined ? {} : { createdAt: { gte: f.from, ...(f.to === undefined ? {} : { lt: f.to }) } }),
          ...(f.after === undefined
            ? {}
            : {
                AND: [
                  {
                    OR: [
                      { createdAt: { lt: new Date(f.after[0]) } },
                      { createdAt: new Date(f.after[0]), receiptId: { lt: f.after[1] } },
                    ],
                  },
                ],
              }),
        },
        orderBy: [{ createdAt: 'desc' }, { receiptId: 'desc' }],
        take: f.limit + 1,
      }),
    );
  }

  async queueKpis(scope: Scope, warehouseId: string | undefined, dayStart: Date) {
    const where = inScope(scope, warehouseId);
    const [pending, open, labels, printed] = await Promise.all([
      this.db.wmsLabelConsignment.count({ where: { ...where, status: 'PENDING' } }),
      this.db.wmsLabelConsignment.aggregate({ where: { ...where, status: { in: ['PENDING', 'IN_PROGRESS'] } }, _sum: { totalQty: true } }),
      this.db.wmsLabelJob.aggregate({ where: { ...where, status: 'GENERATED', createdAt: { gte: dayStart } }, _sum: { labelCount: true } }),
      this.db.wmsLabelPrintJob.aggregate({ where: { ...where, createdAt: { gte: dayStart } }, _sum: { printed: true } }),
    ]);
    return {
      pendingConsignments: pending,
      totalUnits: open._sum.totalQty ?? 0,
      labelsGenerated: labels._sum.labelCount ?? 0,
      printed: printed._sum.printed ?? 0,
    };
  }

  // ── jobs ──

  /** New job; a second open job on the line → 409 QR_ALREADY_GENERATED (partial unique index). */
  async createJob(tx: Tx, data: Prisma.WmsLabelJobUncheckedCreateInput): Promise<JobRow> {
    try {
      return await tx.wmsLabelJob.create({ data });
    } catch (e) {
      if (isUnique(e, 'idempotencyKey'))
        throw new ConflictError('The same request is already being processed', { details: { reason: 'DUPLICATE_REQUEST' } });
      if (isUnique(e))
        throw new ConflictError('This CN line already has labels; cancel that job first', {
          details: { reason: 'QR_ALREADY_GENERATED' },
        });
      throw e;
    }
  }

  jobsOfBatch(receiptIds: readonly string[], batchId: string) {
    if (receiptIds.length === 0) return Promise.resolve([]);
    return this.db.wmsLabelJob.findMany({
      where: { receiptId: { in: [...receiptIds] }, batchId },
      select: { jobNo: true, status: true, createdAt: true, createdBy: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  job(id: string, tx?: Tx): Promise<JobRow | null> {
    return (tx ?? this.db).wmsLabelJob.findUnique({ where: { id } });
  }

  jobByKey(key: string): Promise<JobRow | null> {
    return this.db.wmsLabelJob.findUnique({ where: { idempotencyKey: key } });
  }

  async lockJob(tx: Tx, id: string): Promise<JobRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_label_jobs" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsLabelJob.findUnique({ where: { id } });
  }

  async updateJob(tx: Tx, id: string, data: Prisma.WmsLabelJobUncheckedUpdateInput): Promise<void> {
    await tx.wmsLabelJob.update({ where: { id }, data: { ...data, version: { increment: 1 } }, select: { id: true } });
  }

  jobsOfReceipts(receiptIds: readonly string[], tx?: Tx): Promise<JobRow[]> {
    if (receiptIds.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).wmsLabelJob.findMany({
      where: { receiptId: { in: [...receiptIds] } },
      orderBy: [{ receiptId: 'asc' }, { lineNo: 'asc' }, { createdAt: 'asc' }],
    });
  }

  jobsByIds(ids: readonly string[]): Promise<JobRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return this.db.wmsLabelJob.findMany({ where: { id: { in: [...new Set(ids)] } } });
  }

  // ── parent labels ──

  /** One level of parent labels for a job (set-based insert). */
  async insertLevel(
    tx: Tx,
    l: {
      prefix: string;
      level: string;
      count: number;
      unitsPer: number;
      childUnits: number;
      qty: number;
      parentPrefix: string | null;
      perParent: number;
      warehouseId: string;
      jobId: string;
      receiptId: string;
      lineNo: number;
      batchId: string;
      variantId: string;
    },
  ): Promise<void> {
    if (l.count <= 0) return;
    await tx.$executeRaw`
      INSERT INTO "warehouse_labels" ("code", "level", "warehouseId", "jobId", "receiptId", "lineNo", "batchId",
        "variantId", "parentCode", "seq", "childCount", "unitCount", "updatedAt")
      SELECT ${l.prefix}::text || lpad(g::text, 4, '0'), ${l.level}::"WmsLabelLevel", ${l.warehouseId}::uuid,
        ${l.jobId}::uuid, ${l.receiptId}::uuid, ${l.lineNo}::int, ${l.batchId}::uuid, ${l.variantId}::uuid,
        CASE WHEN ${l.parentPrefix}::text IS NULL THEN NULL
          ELSE ${l.parentPrefix}::text || lpad((((g - 1) / ${Math.max(1, l.perParent)}::int) + 1)::text, 4, '0') END,
        g,
        ceil(least(${l.unitsPer}::int, ${l.qty}::int - (g - 1) * ${l.unitsPer}::int)::numeric / ${l.childUnits}::int)::int,
        least(${l.unitsPer}::int, ${l.qty}::int - (g - 1) * ${l.unitsPer}::int),
        now()
      FROM generate_series(1, ${l.count}::int) AS g`;
  }

  list(f: {
    jobIds: readonly string[];
    level?: string;
    printStatus?: string;
    scanStatus?: string;
    q?: string;
    after?: string;
    /** Never sent to a printer (printCount = 0). */
    unsent?: boolean;
    activeOnly?: boolean;
    limit: number;
  }): Promise<LabelRow[]> {
    if (f.jobIds.length === 0) return Promise.resolve([]);
    const q = f.q?.trim().toUpperCase();
    return this.db.wmsLabel.findMany({
      where: {
        jobId: { in: [...f.jobIds] },
        ...(f.level === undefined ? {} : { level: f.level as 'CASE' }),
        ...(f.printStatus === undefined ? {} : { printStatus: f.printStatus }),
        ...(f.scanStatus === undefined ? {} : { scanStatus: f.scanStatus }),
        ...(f.unsent === true ? { printCount: 0 } : {}),
        ...(f.activeOnly === true ? { status: 'ACTIVE' as const } : {}),
        code: {
          ...(q === undefined || q === '' ? {} : { startsWith: q }),
          ...(f.after === undefined ? {} : { gt: f.after }),
        },
      },
      orderBy: { code: 'asc' },
      take: f.limit,
    });
  }

  facets(jobIds: readonly string[]) {
    if (jobIds.length === 0) return Promise.resolve([]);
    return this.db.wmsLabel.groupBy({
      by: ['level', 'printStatus', 'scanStatus'],
      where: { jobId: { in: [...jobIds] } },
      _count: { _all: true },
    });
  }

  label(code: string, tx?: Tx): Promise<LabelRow | null> {
    return (tx ?? this.db).wmsLabel.findUnique({ where: { code } });
  }

  labels(codes: readonly string[], tx?: Tx): Promise<LabelRow[]> {
    if (codes.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).wmsLabel.findMany({ where: { code: { in: [...new Set(codes)] } } });
  }

  /** D-75: the ACTIVE PALLET label at or above each code (label chain, at most 4 levels). */
  palletsAbove(codes: readonly string[]): Promise<{ code: string; pallet: string }[]> {
    if (codes.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw`
      WITH RECURSIVE up AS (
        SELECT "code" AS start, "code", "parentCode", "level", "status", 0 AS depth FROM "warehouse_labels"
        WHERE "code" = ANY(${[...new Set(codes)]}::text[])
        UNION ALL
        SELECT up.start, l."code", l."parentCode", l."level", l."status", up.depth + 1
        FROM "warehouse_labels" l JOIN up ON l."code" = up."parentCode" WHERE up.depth < 4
      )
      SELECT start AS code, "code" AS pallet FROM up WHERE "level" = 'PALLET' AND "status" = 'ACTIVE'`;
  }

  /** Every label in the trees holding these codes (up to the roots, then all the way down). */
  family(tx: Tx | undefined, codes: readonly string[]): Promise<{ code: string; parentCode: string | null; status: string; level: string }[]> {
    if (codes.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).$queryRaw`
      WITH RECURSIVE up AS (
        SELECT "code", "parentCode" FROM "warehouse_labels" WHERE "code" = ANY(${[...new Set(codes)]}::text[])
        UNION
        SELECT l."code", l."parentCode" FROM "warehouse_labels" l JOIN up ON l."code" = up."parentCode"
      ), down AS (
        SELECT "code", "parentCode", "status", "level" FROM "warehouse_labels"
        WHERE "code" IN (SELECT "code" FROM up WHERE "parentCode" IS NULL)
        UNION
        SELECT l."code", l."parentCode", l."status", l."level" FROM "warehouse_labels" l JOIN down d ON l."parentCode" = d."code"
      )
      SELECT "code", "parentCode", "status"::text AS "status", "level"::text AS "level" FROM down`;
  }

  /** A label and everything under it. */
  subtree(code: string, tx?: Tx): Promise<{ code: string; parentCode: string | null; status: string; level: string }[]> {
    return (tx ?? this.db).$queryRaw`
      WITH RECURSIVE down AS (
        SELECT "code", "parentCode", "status", "level" FROM "warehouse_labels" WHERE "code" = ${code}
        UNION
        SELECT l."code", l."parentCode", l."status", l."level" FROM "warehouse_labels" l JOIN down d ON l."parentCode" = d."code"
      )
      SELECT "code", "parentCode", "status"::text AS "status", "level"::text AS "level" FROM down`;
  }

  async setStatus(tx: Tx, codes: readonly string[], status: 'ACTIVE' | 'BROKEN' | 'VOID' | 'REPLACED', onlyFrom?: string): Promise<number> {
    if (codes.length === 0) return 0;
    const r = await tx.wmsLabel.updateMany({
      where: { code: { in: [...codes] }, ...(onlyFrom === undefined ? {} : { status: onlyFrom as 'ACTIVE' }) },
      data: { status },
    });
    return r.count;
  }

  async voidJobLabels(tx: Tx, jobId: string): Promise<void> {
    await tx.wmsLabel.updateMany({ where: { jobId }, data: { status: 'VOID' } });
  }

  async printedOfJob(tx: Tx, jobId: string): Promise<number> {
    return tx.wmsLabel.count({ where: { jobId, printCount: { gt: 0 } } });
  }

  bumpPrint(tx: Tx, codes: readonly string[]): Promise<number> {
    if (codes.length === 0) return Promise.resolve(0);
    return tx.$executeRaw`
      UPDATE "warehouse_labels" SET "printCount" = "printCount" + 1, "updatedAt" = now()
      WHERE "code" = ANY(${[...new Set(codes)]}::text[])`;
  }

  async setPrinted(tx: Tx, codes: readonly string[]): Promise<void> {
    if (codes.length === 0) return;
    await tx.wmsLabel.updateMany({ where: { code: { in: [...codes] } }, data: { printStatus: 'PRINTED' } });
  }

  async setScan(tx: Tx, code: string, status: 'VERIFIED' | 'INVALID'): Promise<void> {
    await tx.wmsLabel.updateMany({ where: { code }, data: { scanStatus: status, lastScannedAt: new Date() } });
  }

  async createLabel(tx: Tx, data: Prisma.WmsLabelUncheckedCreateInput): Promise<void> {
    await tx.wmsLabel.create({ data, select: { code: true } });
  }

  async reparentLabels(tx: Tx, from: string, to: string): Promise<void> {
    await tx.wmsLabel.updateMany({ where: { parentCode: from }, data: { parentCode: to } });
  }

  /** Printed / verified parent labels per job. */
  jobStats(jobIds: readonly string[]): Promise<{ jobId: string; total: number; printed: number; verified: number }[]> {
    if (jobIds.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw`
      SELECT "jobId", count(*)::int AS "total",
        count(*) FILTER (WHERE "printStatus" = 'PRINTED')::int AS "printed",
        count(*) FILTER (WHERE "scanStatus" = 'VERIFIED')::int AS "verified"
      FROM "warehouse_labels" WHERE "jobId" = ANY(${[...jobIds]}::uuid[]) AND "status" <> 'VOID' GROUP BY 1`;
  }

  // ── print jobs ──

  createPrintJob(tx: Tx, data: Prisma.WmsLabelPrintJobUncheckedCreateInput): Promise<PrintJobRow> {
    return tx.wmsLabelPrintJob.create({ data });
  }

  printJob(id: string, tx?: Tx): Promise<PrintJobRow | null> {
    return (tx ?? this.db).wmsLabelPrintJob.findUnique({ where: { id } });
  }

  async lockPrintJob(tx: Tx, id: string): Promise<PrintJobRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_label_print_jobs" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsLabelPrintJob.findUnique({ where: { id } });
  }

  async updatePrintJob(tx: Tx, id: string, data: Prisma.WmsLabelPrintJobUncheckedUpdateInput): Promise<void> {
    await tx.wmsLabelPrintJob.update({ where: { id }, data: { ...data, version: { increment: 1 } }, select: { id: true } });
  }

  printLog(
    scope: Scope,
    f: { warehouseId?: string; from: Date; to: Date; reprints?: boolean; labelJobId?: string; after?: [string, string]; limit: number },
  ): Promise<Omit<PrintJobRow, 'codes'>[]> {
    return this.db.wmsLabelPrintJob.findMany({
      where: {
        ...inScope(scope, f.warehouseId),
        createdAt: { gte: f.from, lt: f.to },
        ...(f.reprints === undefined ? {} : { reprintOf: f.reprints ? { not: null } : null }),
        ...(f.labelJobId === undefined ? {} : { labelJobId: f.labelJobId }),
        ...(f.after === undefined
          ? {}
          : {
              OR: [
                { createdAt: { lt: new Date(f.after[0]) } },
                { createdAt: new Date(f.after[0]), id: { lt: f.after[1] } },
              ],
            }),
      },
      omit: { codes: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: f.limit + 1,
    });
  }

  async printKpis(scope: Scope, warehouseId: string | undefined, from: Date, to: Date) {
    const where = { ...inScope(scope, warehouseId), createdAt: { gte: from, lt: to } };
    const [all, reprints, failed] = await Promise.all([
      this.db.wmsLabelPrintJob.aggregate({ where, _sum: { printed: true, total: true }, _count: { _all: true } }),
      this.db.wmsLabelPrintJob.aggregate({ where: { ...where, reprintOf: { not: null } }, _sum: { total: true } }),
      this.db.wmsLabelPrintJob.count({ where: { ...where, status: 'FAILED' } }),
    ]);
    return {
      printJobs: all._count._all,
      labelsSent: all._sum.total ?? 0,
      printed: all._sum.printed ?? 0,
      reprinted: reprints._sum.total ?? 0,
      failedJobs: failed,
    };
  }

  printJobsWithCode(code: string, limit: number): Promise<Omit<PrintJobRow, 'codes'>[]> {
    return this.db.wmsLabelPrintJob.findMany({
      where: { codes: { has: code } },
      omit: { codes: true },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  // ── scans (append-only) ──

  async insertScan(tx: Tx, data: Prisma.WmsLabelScanUncheckedCreateInput): Promise<void> {
    await tx.wmsLabelScan.create({ data, select: { id: true } });
  }

  scansOf(code: string, limit: number): Promise<ScanRow[]> {
    return this.db.wmsLabelScan.findMany({ where: { code }, orderBy: { scannedAt: 'desc' }, take: limit });
  }

  async scanKpis(scope: Scope, warehouseId: string | undefined, from: Date, to: Date) {
    const rows = await this.db.wmsLabelScan.groupBy({
      by: ['result'],
      where: { ...inScope(scope, warehouseId), scannedAt: { gte: from, lt: to } },
      _count: { _all: true },
    });
    const n = (r: string) => rows.find((x) => x.result === r)?._count._all ?? 0;
    return { verified: n('VERIFIED'), invalid: n('INVALID') };
  }

  // ── vendor barcode maps ──

  maps(f: { status?: string; q?: string; variantId?: string; after?: string; limit: number }): Promise<BarcodeMapRow[]> {
    const q = f.q?.trim();
    return this.db.wmsBarcodeMap.findMany({
      where: {
        ...(f.status === undefined ? {} : { status: f.status }),
        ...(q === undefined || q === '' ? {} : { vendorBarcode: { startsWith: q } }),
        ...(f.variantId === undefined ? {} : { variantId: f.variantId }),
        ...(f.after === undefined ? {} : { id: { lt: f.after } }),
      },
      orderBy: { id: 'desc' },
      take: f.limit + 1,
    });
  }

  map(id: string, tx?: Tx): Promise<BarcodeMapRow | null> {
    return (tx ?? this.db).wmsBarcodeMap.findUnique({ where: { id } });
  }

  activeMap(vendorBarcode: string): Promise<BarcodeMapRow | null> {
    return this.db.wmsBarcodeMap.findFirst({ where: { vendorBarcode, status: 'ACTIVE' } });
  }

  /** One ACTIVE map per barcode (partial unique) → 409 BARCODE_MAPPED. */
  async createMap(tx: Tx, data: Prisma.WmsBarcodeMapUncheckedCreateInput): Promise<BarcodeMapRow> {
    try {
      return await tx.wmsBarcodeMap.create({ data });
    } catch (e) {
      if (isUnique(e))
        throw new ConflictError('This vendor barcode is already mapped', { details: { reason: 'BARCODE_MAPPED' } });
      throw e;
    }
  }

  /** Version-guarded update; false = stale version. */
  async updateMap(tx: Tx, id: string, version: number, data: Prisma.WmsBarcodeMapUncheckedUpdateInput): Promise<boolean> {
    try {
      const r = await tx.wmsBarcodeMap.updateMany({ where: { id, version }, data: { ...data, version: { increment: 1 } } });
      return r.count === 1;
    } catch (e) {
      if (isUnique(e))
        throw new ConflictError('This vendor barcode is already mapped', { details: { reason: 'BARCODE_MAPPED' } });
      throw e;
    }
  }
}
