import type { SlaRow } from '@farmx/common/metrics';
import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';

import { type InboxFilter, type InboxRow, inboxSql } from '../approvals/index.js';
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
const LIST_LINE = { expectedQty: true, countedQty: true, damagedQty: true, receiptId: true } as const;

export interface ListFilters {
  warehouseId?: string;
  statuses: readonly ReceivingStatus[];
  q?: string;
  vendorId?: string;
  from?: Date;
  to?: Date;
  inspectionResults?: readonly string[];
  grnSubmitted?: boolean;
  dueFrom?: Date;
  dueTo?: Date;
  variantIds?: readonly string[];
}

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

  private listWhere(scope: Scope, q: ListFilters): Prisma.WmsReceivingWhereInput {
    return {
      ...whereScope(scope, q.warehouseId),
      status: { in: [...q.statuses] },
      ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
      ...(q.q === undefined ? {} : { searchText: { contains: q.q.toLowerCase() } }),
      ...(q.from === undefined && q.to === undefined
        ? {}
        : { createdAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lt: q.to } : {}) } }),
      // D-78 stage / GRN status / scheduled date / product category
      ...(q.inspectionResults === undefined
        ? {}
        : { inspectionResult: { in: [...q.inspectionResults] } }),
      ...(q.grnSubmitted === undefined
        ? {}
        : { grnSubmittedAt: q.grnSubmitted ? { not: null } : null }),
      ...(q.dueFrom === undefined || q.dueTo === undefined
        ? {}
        : { dueAt: { gte: q.dueFrom, lt: q.dueTo } }),
      ...(q.variantIds === undefined
        ? {}
        : { lines: { some: { variantId: { in: [...q.variantIds] } } } }),
    };
  }

  /** Newest first: keyset (createdAt, id), or `offset` for numbered pages (D-78). */
  list(scope: Scope, q: ListFilters & { after?: [string, string]; limit: number; offset?: number }) {
    return withPrismaErrors(() =>
      this.db.wmsReceiving.findMany({
        where: {
          AND: [
            this.listWhere(scope, q),
            q.after === undefined
              ? {}
              : {
                  OR: [
                    { createdAt: { lt: new Date(q.after[0]) } },
                    { createdAt: new Date(q.after[0]), id: { lt: q.after[1] } },
                  ],
                },
          ],
        },
        include: { lines: { select: LIST_LINE } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
        ...(q.offset === undefined ? {} : { skip: q.offset }),
      }),
    );
  }

  countList(scope: Scope, q: ListFilters): Promise<number> {
    return withPrismaErrors(() =>
      this.db.wmsReceiving.count({ where: this.listWhere(scope, q), take: 10_001 }),
    );
  }

  /**
   * D-78 GRN queue: inspected receivings not yet submitted for approval (the READY / BLOCKED
   * split needs documents + variances, so the service decides it in memory over this work queue).
   */
  awaitingGrn(scope: Scope, q: Omit<ListFilters, 'statuses'>, limit: number) {
    return withPrismaErrors(() =>
      this.db.wmsReceiving.findMany({
        where: this.listWhere(scope, { ...q, statuses: ['INSPECTED'], grnSubmitted: false }),
        include: { lines: { select: LIST_LINE } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
      }),
    );
  }

  /** D-78 stage tabs: rows per (status, inspection result) + GRNs waiting for approval. */
  async stageCounts(scope: Scope, warehouseId: string | undefined) {
    const w = whereScope(scope, warehouseId);
    const [groups, pendingApproval, generated] = await Promise.all([
      this.db.wmsReceiving.groupBy({
        by: ['status', 'inspectionResult'],
        where: { ...w, status: { in: ['QUEUED', 'CHALLAN', 'COUNTING', 'REVIEW', 'RECEIVED', 'INSPECTED'] } },
        _count: { _all: true },
      }),
      this.db.wmsReceiving.count({
        where: { ...w, status: 'INSPECTED', grnSubmittedAt: { not: null } },
      }),
      this.db.wmsReceiving.count({ where: { ...w, status: 'GRN_POSTED' }, take: 10_001 }),
    ]);
    return { groups, pendingApproval, generated };
  }

  // ── D-78 comment thread ──

  comments(receivingId: string) {
    return withPrismaErrors(() =>
      this.db.wmsReceivingComment.findMany({
        where: { receivingId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 200,
      }),
    );
  }

  addComment(tx: Tx, data: Prisma.WmsReceivingCommentUncheckedCreateInput) {
    return withPrismaErrors(() => tx.wmsReceivingComment.create({ data }));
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
      include: { lines: { select: LIST_LINE } },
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
  /** D-78 N07: the scoreRaw measures, one row per vendor (most receivings first). */
  async scoreByVendor(
    scope: Scope,
    q: { warehouseId?: string; from: Date; to: Date; limit: number; offset: number },
  ) {
    const w =
      q.warehouseId !== undefined
        ? Prisma.sql`AND r."warehouseId" = ${q.warehouseId}::uuid`
        : scope === 'ALL'
          ? Prisma.empty
          : Prisma.sql`AND r."warehouseId" = ANY(${[...scope]}::uuid[])`;
    const rows = await this.db.$queryRaw<
      {
        vendorId: string;
        vendorName: string | null;
        receivings: bigint;
        otif: bigint;
        expected: bigint;
        absvar: bigint;
        counted: bigint;
        damaged: bigint;
        lines: bigint;
        good: bigint;
        held: bigint;
        total: bigint;
      }[]
    >(Prisma.sql`
      WITH r AS (
        SELECT r."id", r."vendorId", r."vendorName", r."dueAt", r."createdAt",
               SUM(l."expectedQty") AS "expected", SUM(l."countedQty") AS "counted",
               SUM(l."damagedQty") AS "damaged", SUM(ABS(l."countedQty" - l."expectedQty")) FILTER (WHERE l."restockRequestId" IS NOT NULL) AS "absvar",
               COUNT(*) AS "lines",
               COUNT(*) FILTER (WHERE l."expiryDate" IS NULL OR l."expiryDate" >= (r."createdAt"::date + 180)) AS "good"
        FROM "warehouse_receivings" r JOIN "warehouse_receiving_lines" l ON l."receivingId" = r."id"
        WHERE r."status" = 'GRN_POSTED' AND r."grnPostedAt" >= ${q.from} AND r."grnPostedAt" < ${q.to}
              AND r."vendorId" IS NOT NULL ${w}
        GROUP BY r."id"
      ), h AS (
        SELECT r."vendorId", SUM(x."qty") AS "held"
        FROM "warehouse_receiving_variances" x JOIN r ON r."id" = x."receivingId"
        WHERE x."type" = 'QUALITY' GROUP BY r."vendorId"
      )
      SELECT r."vendorId", MAX(r."vendorName") AS "vendorName", COUNT(*) AS "receivings",
             COUNT(*) FILTER (WHERE (r."dueAt" IS NULL OR r."createdAt" < r."dueAt" + interval '1 day')
                               AND r."counted" - r."damaged" >= r."expected") AS "otif",
             COALESCE(SUM(r."expected"), 0) AS "expected", COALESCE(SUM(r."absvar"), 0) AS "absvar",
             COALESCE(SUM(r."counted"), 0) AS "counted", COALESCE(SUM(r."damaged"), 0) AS "damaged",
             COALESCE(SUM(r."lines"), 0) AS "lines", COALESCE(SUM(r."good"), 0) AS "good",
             COALESCE((SELECT h."held" FROM h WHERE h."vendorId" = r."vendorId"), 0) AS "held",
             COUNT(*) OVER () AS "total"
      FROM r GROUP BY r."vendorId"
      ORDER BY COUNT(*) DESC, r."vendorId"
      LIMIT ${q.limit} OFFSET ${q.offset}`);
    const n = (b: bigint) => Number(b);
    return {
      total: rows[0] === undefined ? 0 : n(rows[0].total),
      rows: rows.map((x) => ({
        vendorId: x.vendorId,
        vendorName: x.vendorName,
        receivings: n(x.receivings),
        onTimeInFull: n(x.otif),
        expected: n(x.expected),
        absVariance: n(x.absvar),
        counted: n(x.counted),
        rejected: n(x.damaged) + n(x.held),
        lines: n(x.lines),
        goodShelfLife: n(x.good),
      })),
    };
  }

  /** D-78 N07: open variances + open debit notes per vendor (same rule as `claims().active`). */
  async openClaimsByVendor(vendorIds: readonly string[], scope: Scope) {
    if (vendorIds.length === 0) return new Map<string, number>();
    const w = scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } };
    const v = { vendorId: { in: [...vendorIds] } };
    const [vars, dns] = await Promise.all([
      this.db.wmsReceivingVariance.groupBy({
        by: ['vendorId'],
        where: { ...w, ...v, status: { in: ['OPEN', 'PENDING_APPROVAL', 'APPROVED'] } },
        _count: { _all: true },
      }),
      this.db.wmsDebitNote.groupBy({
        by: ['vendorId'],
        where: { ...w, ...v, status: { in: ['DRAFT', 'PENDING_APPROVAL'] } },
        _count: { _all: true },
      }),
    ]);
    const out = new Map<string, number>();
    for (const g of [...vars, ...dns])
      if (g.vendorId !== null) out.set(g.vendorId, (out.get(g.vendorId) ?? 0) + g._count._all);
    return out;
  }

  /** D-78 C13: GRNs posted per IST day of one warehouse (consignments + counted units). */
  async postedTrend(warehouseId: string, from: Date, to: Date) {
    const rows = await this.db.$queryRaw<{ day: string; consignments: bigint; qty: bigint }[]>(
      Prisma.sql`
      SELECT to_char((r."grnPostedAt" + interval '330 minutes')::date, 'YYYY-MM-DD') AS "day",
             COUNT(DISTINCT r."id") AS "consignments", COALESCE(SUM(l."countedQty"), 0) AS "qty"
      FROM "warehouse_receivings" r LEFT JOIN "warehouse_receiving_lines" l ON l."receivingId" = r."id"
      WHERE r."warehouseId" = ${warehouseId}::uuid AND r."status" = 'GRN_POSTED'
            AND r."grnPostedAt" >= ${from} AND r."grnPostedAt" < ${to}
      GROUP BY 1`,
    );
    return rows.map((x) => ({
      day: x.day,
      consignments: Number(x.consignments),
      receivedQty: Number(x.qty),
    }));
  }

  /** D-78 C13: inspected receivings not fully accepted + variances still open. */
  async overviewExtras(warehouseId: string) {
    const [qcHolds, discrepancies] = await Promise.all([
      this.db.wmsReceiving.count({
        where: {
          warehouseId,
          status: 'INSPECTED',
          inspectionResult: { in: ['PARTIAL', 'REJECT'] },
        },
      }),
      this.db.wmsReceivingVariance.count({
        where: { warehouseId, status: { in: ['OPEN', 'PENDING_APPROVAL'] } },
      }),
    ]);
    return { qcHolds, discrepancies };
  }

  /** D-78 C23: vendor ASN reference of receivings. */
  async asnRefs(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db.wmsReceiving.findMany({
      where: { id: { in: [...new Set(ids)] }, asnRef: { not: null } },
      select: { id: true, asnRef: true },
    });
    return new Map(rows.flatMap((r) => (r.asnRef === null ? [] : [[r.id, r.asnRef] as const])));
  }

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

  /** D-78 N03: the caller's variances, debit notes and GRN approval requests (sent back = REJECTED). */
  inboxRows(f: InboxFilter, subjects: readonly string[], take: number): Promise<InboxRow[]> {
    const parts: Prisma.Sql[] = [];
    if (subjects.includes('RECEIVING_VARIANCE'))
      parts.push(Prisma.sql`SELECT 'RECEIVING_VARIANCE'::text AS subject, v."id", v."varNo" AS "refNo",
          ('Receiving variance · ' || v."type"::text || ' ' || v."qty") AS title, v."submittedBy" AS "requestedBy", v."submittedAt" AS "requestedAt",
          (CASE v."status"::text WHEN 'PENDING_APPROVAL' THEN 'PENDING' WHEN 'APPROVED' THEN 'APPROVED' WHEN 'RESOLVED' THEN 'APPROVED'
            WHEN 'CANCELLED' THEN 'CANCELLED' ELSE 'REJECTED' END) AS status,
          v."decidedAt", v."warehouseId", ('receiving/variances/' || v."id") AS "deepLink"
        FROM "warehouse_receiving_variances" v WHERE v."submittedBy" IS NOT NULL`);
    if (subjects.includes('DEBIT_NOTE'))
      parts.push(Prisma.sql`SELECT 'DEBIT_NOTE'::text, d."id", d."dnNo", ('Debit note · ' || d."dnNo"), d."submittedBy", d."submittedAt",
          (CASE d."status"::text WHEN 'PENDING_APPROVAL' THEN 'PENDING' WHEN 'APPROVED' THEN 'APPROVED' WHEN 'CANCELLED' THEN 'CANCELLED' ELSE 'REJECTED' END),
          d."decidedAt", d."warehouseId", ('receiving/debit-notes/' || d."id")
        FROM "warehouse_debit_notes" d WHERE d."submittedBy" IS NOT NULL`);
    if (subjects.includes('GRN'))
      parts.push(Prisma.sql`SELECT 'GRN'::text, r."id", r."rcvNo", ('GRN approval · ' || r."rcvNo"), r."grnSubmittedBy", r."grnSubmittedAt",
          (CASE WHEN r."grnPostedAt" IS NOT NULL THEN 'APPROVED' WHEN r."grnRejectedAt" >= r."grnSubmittedAt" THEN 'REJECTED' ELSE 'PENDING' END),
          COALESCE(r."grnPostedAt", r."grnRejectedAt"), r."warehouseId", ('receiving/' || r."id")
        FROM "warehouse_receivings" r WHERE r."grnSubmittedBy" IS NOT NULL`);
    if (parts.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw<InboxRow[]>(inboxSql(Prisma.join(parts, ' UNION ALL '), f, take));
  }

  /** D-78 D5: posted GRNs of vendor receivings in scope. */
  async postedVendorGrns(warehouseIds: 'ALL' | readonly string[]): Promise<number> {
    return withPrismaErrors(() =>
      this.db.wmsReceiving.count({
        where: {
          status: 'GRN_POSTED',
          vendorId: { not: null },
          ...(warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...warehouseIds] } }),
        },
      }),
    );
  }
}
