import type { SlaRow } from '@farmx/common/metrics';
import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { ReceivingStatus } from './receiving.rules.js';

type Db = Cradle['db'];
type Scope = 'ALL' | readonly string[];

export type ReceivingRow = Prisma.WmsReceivingGetPayload<{ include: { lines: true } }>;
export type ReceivingHead = Prisma.WmsReceivingGetPayload<object>;
export type VarianceRow = Prisma.WmsReceivingVarianceGetPayload<object>;
export type DebitNoteRow = Prisma.WmsDebitNoteGetPayload<{ include: { lines: true } }>;
export type DisposalRow = Prisma.WmsReceivingDisposalGetPayload<object>;
export type LineInsert = Omit<Prisma.WmsReceivingLineCreateManyInput, 'receivingId'>;

const whereScope = (scope: Scope, warehouseId?: string) =>
  warehouseId !== undefined
    ? { warehouseId }
    : scope === 'ALL'
      ? {}
      : { warehouseId: { in: [...scope] } };

const LINES = { lines: { orderBy: { lineNo: 'asc' as const } } };

/** D-74 W6 receiving: own tables only (receivings, lines, scans, variances, debit notes, disposals). */
export class ReceivingRepository {
  private readonly db: Db;

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-76 #74: receiving variances (entered = submitted, decided = approved, resolved or sent back). */
  async varianceSlaRows(scope: 'ALL' | readonly string[], gte: Date, lt: Date): Promise<SlaRow[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsReceivingVariance.findMany({
        where: {
          ...(scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } }),
          submittedAt: { not: null },
          OR: [{ status: 'PENDING_APPROVAL' }, { submittedAt: { gte, lt } }],
        },
        select: {
          submittedAt: true,
          decidedAt: true,
          resolvedAt: true,
          updatedAt: true,
          status: true,
        },
      }),
    );
    return rows.map((r) => ({
      enteredAt: r.submittedAt ?? r.updatedAt,
      decidedAt:
        r.status === 'PENDING_APPROVAL' ? null : (r.decidedAt ?? r.resolvedAt ?? r.updatedAt),
    }));
  }

  /** D-76 #74: debit notes (entered = submitted, decided = approved, cancelled or sent back). */
  async debitNoteSlaRows(scope: 'ALL' | readonly string[], gte: Date, lt: Date): Promise<SlaRow[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsDebitNote.findMany({
        where: {
          ...(scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } }),
          submittedAt: { not: null },
          OR: [{ status: 'PENDING_APPROVAL' }, { submittedAt: { gte, lt } }],
        },
        select: {
          submittedAt: true,
          decidedAt: true,
          cancelledAt: true,
          updatedAt: true,
          status: true,
        },
      }),
    );
    return rows.map((r) => ({
      enteredAt: r.submittedAt ?? r.updatedAt,
      decidedAt:
        r.status === 'PENDING_APPROVAL' ? null : (r.decidedAt ?? r.cancelledAt ?? r.updatedAt),
    }));
  }

  /** D-76 #74: rejected stock to write off (entered = raised, decided = approved or rejected). */
  async disposalSlaRows(scope: 'ALL' | readonly string[], gte: Date, lt: Date): Promise<SlaRow[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsReceivingDisposal.findMany({
        where: {
          ...(scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } }),
          OR: [{ status: 'PENDING' }, { createdAt: { gte, lt } }],
        },
        select: { createdAt: true, decidedAt: true },
      }),
    );
    return rows.map((r) => ({ enteredAt: r.createdAt, decidedAt: r.decidedAt }));
  }

  // ── receivings ──

  async create(tx: Tx, head: Prisma.WmsReceivingUncheckedCreateInput, lines: LineInsert[]) {
    const r = await tx.wmsReceiving.create({ data: head, select: { id: true } });
    if (lines.length > 0)
      await tx.wmsReceivingLine.createMany({
        data: lines.map((l) => ({ ...l, receivingId: r.id })),
      });
    return r.id;
  }

  /** D-74 header search: RCV number prefix (unique index), newest first. */
  search(scope: 'ALL' | readonly string[], prefix: string, limit: number) {
    return this.db.wmsReceiving.findMany({
      where: {
        rcvNo: { startsWith: prefix },
        ...(scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } }),
      },
      select: { id: true, rcvNo: true, vendorName: true, status: true, warehouseId: true },
      orderBy: { rcvNo: 'desc' },
      take: limit,
    });
  }

  get(id: string, tx?: Tx): Promise<ReceivingRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsReceiving.findUnique({ where: { id }, include: LINES }),
    );
  }

  /** Row lock (FOR UPDATE) then the row with its lines. */
  async lock(tx: Tx, id: string): Promise<ReceivingRow | null> {
    await tx.$queryRaw`SELECT "id" FROM "warehouse_receivings" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsReceiving.findUnique({ where: { id }, include: LINES });
  }

  /** D-74 W8: inspection outcome of receivings (release-check), newest first. */
  inspections(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return this.db.wmsReceiving.findMany({
      where: { id: { in: [...ids] }, inspectedAt: { not: null } },
      select: {
        id: true,
        rcvNo: true,
        inspectionNo: true,
        inspectionResult: true,
        inspectedAt: true,
        grnPostedAt: true,
      },
      orderBy: { inspectedAt: 'desc' },
    });
  }

  /** Document numbers + who/when per receiving (batch traceability chain). */
  traceDocs(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return this.db.wmsReceiving.findMany({
      where: { id: { in: [...ids] } },
      select: {
        id: true,
        rcvNo: true,
        gateEntryNo: true,
        poNo: true,
        createdAt: true,
        createdBy: true,
        confirmedAt: true,
        confirmedBy: true,
        inspectionNo: true,
        inspectedAt: true,
        inspectedBy: true,
        grnPostedAt: true,
        grnPostedBy: true,
      },
    });
  }

  byKey(col: 'confirmKey' | 'grnKey', key: string) {
    return withPrismaErrors(() =>
      this.db.wmsReceiving.findFirst({ where: { [col]: key }, select: { id: true } }),
    );
  }

  byGateEntry(gateEntryId: string, tx?: Tx) {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsReceiving.findFirst({
        where: { gateEntryId },
        select: { id: true, rcvNo: true },
      }),
    );
  }

  async update(tx: Tx, id: string, data: Prisma.WmsReceivingUncheckedUpdateInput): Promise<void> {
    await tx.wmsReceiving.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: { id: true },
    });
  }

  async replaceLines(tx: Tx, receivingId: string, lines: LineInsert[]): Promise<void> {
    await tx.wmsReceivingLine.deleteMany({ where: { receivingId } });
    if (lines.length > 0)
      await tx.wmsReceivingLine.createMany({ data: lines.map((l) => ({ ...l, receivingId })) });
  }

  async setLineReceipt(
    tx: Tx,
    receivingId: string,
    lineNo: number,
    receiptId: string,
    receiptLineNo: number,
  ) {
    await tx.wmsReceivingLine.update({
      where: { receivingId_lineNo: { receivingId, lineNo } },
      data: { receiptId, receiptLineNo },
      select: { lineNo: true },
    });
  }

  list(
    scope: Scope,
    q: {
      warehouseId?: string;
      statuses: readonly ReceivingStatus[];
      q?: string;
      vendorId?: string;
      from?: Date;
      to?: Date;
      after?: [string, string];
      limit: number;
    },
  ) {
    return withPrismaErrors(() =>
      this.db.wmsReceiving.findMany({
        where: {
          ...whereScope(scope, q.warehouseId),
          status: { in: [...q.statuses] },
          ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
          ...(q.q === undefined ? {} : { searchText: { contains: q.q.toLowerCase() } }),
          ...(q.from === undefined && q.to === undefined
            ? {}
            : { createdAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lt: q.to } : {}) } }),
          ...(q.after === undefined
            ? {}
            : {
                OR: [
                  { createdAt: { lt: new Date(q.after[0]) } },
                  { createdAt: new Date(q.after[0]), id: { lt: q.after[1] } },
                ],
              }),
        },
        include: { lines: { select: { expectedQty: true, countedQty: true, damagedQty: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
      }),
    );
  }

  /** Receivings with an OPEN / PENDING variance (variances tab), newest first. */
  async withOpenVariances(
    scope: Scope,
    q: { warehouseId?: string; limit: number; after?: [string, string] },
  ) {
    const where =
      q.warehouseId !== undefined
        ? Prisma.sql`AND v."warehouseId" = ${q.warehouseId}::uuid`
        : scope === 'ALL'
          ? Prisma.empty
          : Prisma.sql`AND v."warehouseId" = ANY(${[...scope]}::uuid[])`;
    const rows = await this.db.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT r."id" FROM "warehouse_receivings" r
      WHERE EXISTS (SELECT 1 FROM "warehouse_receiving_variances" v
                    WHERE v."receivingId" = r."id" AND v."status" IN ('OPEN','PENDING_APPROVAL') ${where})
      ${q.after === undefined ? Prisma.empty : Prisma.sql`AND (r."createdAt", r."id") < (${new Date(q.after[0])}, ${q.after[1]}::uuid)`}
      ORDER BY r."createdAt" DESC, r."id" DESC LIMIT ${q.limit + 1}`);
    if (rows.length === 0) return [];
    const got = await this.db.wmsReceiving.findMany({
      where: { id: { in: rows.map((r) => r.id) } },
      include: { lines: { select: { expectedQty: true, countedQty: true, damagedQty: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return got;
  }

  async counts(scope: Scope, warehouseId: string | undefined, since: Date) {
    const w = whereScope(scope, warehouseId);
    const [pending, received, variances, grnPending] = await Promise.all([
      this.db.wmsReceiving.count({
        where: {
          ...w,
          status: { in: ['QUEUED', 'CHALLAN', 'COUNTING', 'REVIEW', 'RECEIVED', 'INSPECTED'] },
        },
      }),
      this.db.wmsReceiving.count({
        where: { ...w, status: 'GRN_POSTED', createdAt: { gte: since } },
      }),
      this.db.wmsReceivingVariance.count({
        where: { ...w, status: { in: ['OPEN', 'PENDING_APPROVAL'] } },
      }),
      this.db.wmsReceiving.count({ where: { ...w, status: { in: ['RECEIVED', 'INSPECTED'] } } }),
    ]);
    return { pending, received, variances, grnPending };
  }

  varianceCounts(receivingIds: readonly string[]) {
    if (receivingIds.length === 0) return Promise.resolve([]);
    return this.db.wmsReceivingVariance.groupBy({
      by: ['receivingId'],
      where: {
        receivingId: { in: [...receivingIds] },
        status: { in: ['OPEN', 'PENDING_APPROVAL'] },
      },
      _count: { _all: true },
    });
  }

  // ── blind scans ──

  async addScan(tx: Tx, s: Prisma.WmsReceivingScanUncheckedCreateInput): Promise<boolean> {
    const n = await tx.wmsReceivingScan.createMany({ data: [s], skipDuplicates: true });
    return n.count === 1;
  }

  scan(id: string, tx?: Tx) {
    return (tx ?? this.db).wmsReceivingScan.findUnique({ where: { id } });
  }

  async voidScan(tx: Tx, id: string, by: string): Promise<number> {
    const r = await tx.wmsReceivingScan.updateMany({
      where: { id, voidedAt: null },
      data: { voidedAt: new Date(), voidedBy: by },
    });
    return r.count;
  }

  scans(receivingId: string, tx?: Tx) {
    return (tx ?? this.db).wmsReceivingScan.findMany({
      where: { receivingId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 2000,
    });
  }

  // ── variances ──

  variancesOf(receivingId: string, tx?: Tx): Promise<VarianceRow[]> {
    return (tx ?? this.db).wmsReceivingVariance.findMany({
      where: { receivingId },
      orderBy: [{ lineNo: 'asc' }, { type: 'asc' }],
    });
  }

  async createVariance(tx: Tx, v: Prisma.WmsReceivingVarianceUncheckedCreateInput) {
    return tx.wmsReceivingVariance.create({ data: v });
  }

  async updateVariance(tx: Tx, id: string, data: Prisma.WmsReceivingVarianceUncheckedUpdateInput) {
    return tx.wmsReceivingVariance.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  async lockVariance(tx: Tx, id: string): Promise<VarianceRow | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "warehouse_receiving_variances" WHERE "id" = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) return null;
    return tx.wmsReceivingVariance.findUnique({ where: { id } });
  }

  variance(id: string): Promise<VarianceRow | null> {
    return withPrismaErrors(() => this.db.wmsReceivingVariance.findUnique({ where: { id } }));
  }

  variances(
    scope: Scope,
    q: {
      warehouseId?: string;
      statuses?: readonly string[];
      type?: string;
      vendorId?: string;
      from?: Date;
      to?: Date;
      after?: [string, string];
      limit: number;
    },
  ) {
    return withPrismaErrors(() =>
      this.db.wmsReceivingVariance.findMany({
        where: {
          ...whereScope(scope, q.warehouseId),
          ...(q.statuses === undefined
            ? {}
            : {
                status: {
                  in: q.statuses as Prisma.WmsReceivingVarianceWhereInput['status'] as never,
                },
              }),
          ...(q.type === undefined ? {} : { type: q.type as never }),
          ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
          ...(q.from === undefined
            ? {}
            : { createdAt: { gte: q.from, ...(q.to ? { lt: q.to } : {}) } }),
          ...(q.after === undefined
            ? {}
            : {
                OR: [
                  { createdAt: { lt: new Date(q.after[0]) } },
                  { createdAt: new Date(q.after[0]), id: { lt: q.after[1] } },
                ],
              }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
      }),
    );
  }

  async variancesByDebitNote(tx: Tx, debitNoteId: string) {
    return tx.wmsReceivingVariance.findMany({ where: { debitNoteId } });
  }

  // ── debit notes ──

  async createDebitNote(
    tx: Tx,
    head: Prisma.WmsDebitNoteUncheckedCreateInput,
    lines: Omit<Prisma.WmsDebitNoteLineCreateManyInput, 'debitNoteId'>[],
  ): Promise<string> {
    const d = await tx.wmsDebitNote.create({ data: head, select: { id: true } });
    await tx.wmsDebitNoteLine.createMany({ data: lines.map((l) => ({ ...l, debitNoteId: d.id })) });
    return d.id;
  }

  async replaceDebitNoteLines(
    tx: Tx,
    debitNoteId: string,
    lines: Omit<Prisma.WmsDebitNoteLineCreateManyInput, 'debitNoteId'>[],
  ): Promise<void> {
    await tx.wmsDebitNoteLine.deleteMany({ where: { debitNoteId } });
    await tx.wmsDebitNoteLine.createMany({ data: lines.map((l) => ({ ...l, debitNoteId })) });
  }

  debitNote(id: string, tx?: Tx): Promise<DebitNoteRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsDebitNote.findUnique({ where: { id }, include: LINES }),
    );
  }

  async lockDebitNote(tx: Tx, id: string): Promise<DebitNoteRow | null> {
    await tx.$queryRaw`SELECT "id" FROM "warehouse_debit_notes" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsDebitNote.findUnique({ where: { id }, include: LINES });
  }

  async updateDebitNote(tx: Tx, id: string, data: Prisma.WmsDebitNoteUncheckedUpdateInput) {
    await tx.wmsDebitNote.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: { id: true },
    });
  }

  debitNotes(
    scope: Scope,
    q: {
      warehouseId?: string;
      status?: string;
      vendorId?: string;
      receivingId?: string;
      from?: Date;
      to?: Date;
      after?: [string, string];
      limit: number;
    },
  ) {
    return withPrismaErrors(() =>
      this.db.wmsDebitNote.findMany({
        where: {
          ...whereScope(scope, q.warehouseId),
          ...(q.status === undefined ? {} : { status: q.status as never }),
          ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
          ...(q.receivingId === undefined ? {} : { receivingId: q.receivingId }),
          ...(q.from === undefined
            ? {}
            : { createdAt: { gte: q.from, ...(q.to ? { lt: q.to } : {}) } }),
          ...(q.after === undefined
            ? {}
            : {
                OR: [
                  { createdAt: { lt: new Date(q.after[0]) } },
                  { createdAt: new Date(q.after[0]), id: { lt: q.after[1] } },
                ],
              }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
      }),
    );
  }

  // ── disposals ──

  async createDisposal(tx: Tx, d: Prisma.WmsReceivingDisposalUncheckedCreateInput) {
    return tx.wmsReceivingDisposal.create({ data: d });
  }

  async lockDisposal(tx: Tx, id: string): Promise<DisposalRow | null> {
    await tx.$queryRaw`SELECT "id" FROM "warehouse_receiving_disposals" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsReceivingDisposal.findUnique({ where: { id } });
  }

  async updateDisposal(tx: Tx, id: string, data: Prisma.WmsReceivingDisposalUncheckedUpdateInput) {
    return tx.wmsReceivingDisposal.update({ where: { id }, data });
  }

  pendingDisposalQty(tx: Tx, receivingId: string) {
    return tx.wmsReceivingDisposal.findMany({
      where: { receivingId, status: 'PENDING' },
      select: { lines: true },
    });
  }

  disposals(
    scope: Scope,
    q: {
      warehouseId?: string;
      status?: string;
      receivingId?: string;
      from?: Date;
      to?: Date;
      after?: [string, string];
      limit: number;
    },
  ) {
    return withPrismaErrors(() =>
      this.db.wmsReceivingDisposal.findMany({
        where: {
          ...whereScope(scope, q.warehouseId),
          ...(q.status === undefined ? {} : { status: q.status as never }),
          ...(q.receivingId === undefined ? {} : { receivingId: q.receivingId }),
          ...(q.from === undefined
            ? {}
            : { createdAt: { gte: q.from, ...(q.to ? { lt: q.to } : {}) } }),
          ...(q.after === undefined
            ? {}
            : {
                OR: [
                  { createdAt: { lt: new Date(q.after[0]) } },
                  { createdAt: new Date(q.after[0]), id: { lt: q.after[1] } },
                ],
              }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
      }),
    );
  }

  // ── reports ──

  statusMix(scope: Scope, warehouseId: string | undefined) {
    return this.db.wmsReceiving.groupBy({
      by: ['status'],
      where: {
        ...whereScope(scope, warehouseId),
        status: { in: ['QUEUED', 'CHALLAN', 'COUNTING', 'REVIEW', 'RECEIVED', 'INSPECTED'] },
      },
      _count: { _all: true },
    });
  }

  async postedSince(scope: Scope, warehouseId: string | undefined, since: Date) {
    return this.db.wmsReceiving.findMany({
      where: {
        ...whereScope(scope, warehouseId),
        status: 'GRN_POSTED',
        grnPostedAt: { gte: since },
      },
      select: { grnPostedAt: true, vendorId: true, vendorName: true, id: true },
      take: 5000,
    });
  }

  queue(scope: Scope, warehouseId: string | undefined, limit: number) {
    return this.db.wmsReceiving.findMany({
      where: {
        ...whereScope(scope, warehouseId),
        status: { in: ['QUEUED', 'CHALLAN', 'COUNTING', 'REVIEW', 'RECEIVED', 'INSPECTED'] },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: {
        id: true,
        rcvNo: true,
        vendorName: true,
        vehicleRegNo: true,
        poNo: true,
        status: true,
        createdAt: true,
      },
    });
  }

  /** Per-vendor raw figures over GRN-posted receivings in a window (scorecard). */
  async scoreRaw(
    scope: Scope,
    q: { vendorId?: string; warehouseId?: string; from: Date; to: Date },
  ) {
    const w =
      q.warehouseId !== undefined
        ? Prisma.sql`AND r."warehouseId" = ${q.warehouseId}::uuid`
        : scope === 'ALL'
          ? Prisma.empty
          : Prisma.sql`AND r."warehouseId" = ANY(${[...scope]}::uuid[])`;
    const v =
      q.vendorId === undefined ? Prisma.empty : Prisma.sql`AND r."vendorId" = ${q.vendorId}::uuid`;
    const rows = await this.db.$queryRaw<
      {
        receivings: bigint;
        otif: bigint;
        expected: bigint;
        absvar: bigint;
        counted: bigint;
        damaged: bigint;
        lines: bigint;
        good: bigint;
        held: bigint;
      }[]
    >(Prisma.sql`
      WITH r AS (
        SELECT r."id", r."dueAt", r."createdAt",
               SUM(l."expectedQty") AS "expected", SUM(l."countedQty") AS "counted",
               SUM(l."damagedQty") AS "damaged", SUM(ABS(l."countedQty" - l."expectedQty")) FILTER (WHERE l."restockRequestId" IS NOT NULL) AS "absvar",
               COUNT(*) AS "lines",
               COUNT(*) FILTER (WHERE l."expiryDate" IS NULL OR l."expiryDate" >= (r."createdAt"::date + 180)) AS "good"
        FROM "warehouse_receivings" r JOIN "warehouse_receiving_lines" l ON l."receivingId" = r."id"
        WHERE r."status" = 'GRN_POSTED' AND r."grnPostedAt" >= ${q.from} AND r."grnPostedAt" < ${q.to} ${w} ${v}
        GROUP BY r."id"
      ), h AS (
        SELECT COALESCE(SUM(x."qty"), 0) AS "held" FROM "warehouse_receiving_variances" x
        WHERE x."type" = 'QUALITY' AND x."receivingId" IN (SELECT "id" FROM r)
      )
      SELECT COUNT(*) AS "receivings",
             COUNT(*) FILTER (WHERE (r."dueAt" IS NULL OR r."createdAt" < r."dueAt" + interval '1 day')
                               AND r."counted" - r."damaged" >= r."expected") AS "otif",
             COALESCE(SUM(r."expected"), 0) AS "expected", COALESCE(SUM(r."absvar"), 0) AS "absvar",
             COALESCE(SUM(r."counted"), 0) AS "counted", COALESCE(SUM(r."damaged"), 0) AS "damaged",
             COALESCE(SUM(r."lines"), 0) AS "lines", COALESCE(SUM(r."good"), 0) AS "good",
             (SELECT "held" FROM h) AS "held"
      FROM r`);
    const x = rows[0];
    const n = (b: bigint | undefined) => Number(b ?? 0);
    return {
      receivings: n(x?.receivings),
      onTimeInFull: n(x?.otif),
      expected: n(x?.expected),
      absVariance: n(x?.absvar),
      counted: n(x?.counted),
      rejected: n(x?.damaged) + n(x?.held),
      lines: n(x?.lines),
      goodShelfLife: n(x?.good),
    };
  }

  /** Claims of a vendor: active variances / debit notes, approved variances with no vendor reply > 7 days. */
  async claims(vendorId: string | undefined, scope: Scope) {
    const w = scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } };
    const v = vendorId === undefined ? {} : { vendorId };
    const week = new Date(Date.now() - 7 * 86_400_000);
    const [vars, dns, overdue] = await Promise.all([
      this.db.wmsReceivingVariance.count({
        where: { ...w, ...v, status: { in: ['OPEN', 'PENDING_APPROVAL', 'APPROVED'] } },
      }),
      this.db.wmsDebitNote.count({
        where: { ...w, ...v, status: { in: ['DRAFT', 'PENDING_APPROVAL'] } },
      }),
      this.db.wmsReceivingVariance.count({
        where: { ...w, ...v, status: 'APPROVED', vendorResponse: null, decidedAt: { lt: week } },
      }),
    ]);
    return { active: vars + dns, overdueResponses: overdue };
  }

  topVendors(scope: Scope, q: { warehouseId?: string; from: Date; to: Date; limit: number }) {
    return this.db.wmsReceiving.groupBy({
      by: ['vendorId', 'vendorName'],
      where: {
        ...whereScope(scope, q.warehouseId),
        status: 'GRN_POSTED',
        grnPostedAt: { gte: q.from, lt: q.to },
        vendorId: { not: null },
      },
      _count: { _all: true },
      orderBy: { _count: { id: 'desc' } },
      take: q.limit,
    });
  }

  postedForVendor(
    scope: Scope,
    q: { vendorId: string; from: Date; to: Date; limit: number; after?: [string, string] },
  ) {
    return this.db.wmsReceiving.findMany({
      where: {
        ...(scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } }),
        vendorId: q.vendorId,
        status: 'GRN_POSTED',
        createdAt: { gte: q.from, lt: q.to },
        ...(q.after === undefined
          ? {}
          : {
              OR: [
                { createdAt: { lt: new Date(q.after[0]) } },
                { createdAt: new Date(q.after[0]), id: { lt: q.after[1] } },
              ],
            }),
      },
      include: { lines: { select: { expectedQty: true, countedQty: true, damagedQty: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
    });
  }
}
