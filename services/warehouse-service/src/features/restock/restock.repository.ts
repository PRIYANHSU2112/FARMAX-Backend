import type { SlaRow } from '@farmx/common/metrics';
import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';

import { type InboxFilter, type InboxRow, inboxSql } from '../approvals/index.js';
import type { Cradle } from '@fastify/awilix';
import type { WarehouseScope } from '../../middleware/access.js';

export interface RequestFilter {
  month?: string;
  status?: string;
  type?: string;
  warehouseId?: string;
  priority?: string;
  createdBy?: string;
  q?: string;
}
const REQUEST = {
  id: true,
  requestNo: true,
  type: true,
  destWarehouseId: true,
  sourceWarehouseId: true,
  vendorId: true,
  requiredBy: true,
  periodMonth: true,
  notes: true,
  priority: true,
  status: true,
  createdBy: true,
  submittedAt: true,
  submittedBy: true,
  decidedAt: true,
  decidedBy: true,
  decisionNote: true,
  poNo: true,
  poIssuedAt: true,
  subtotal: true,
  taxTotal: true,
  total: true,
  closedAt: true,
  closeReason: true,
  version: true,
  createdAt: true,
  updatedAt: true,
  lines: true,
} as const satisfies Prisma.WmsRestockRequestSelect;
export type RequestRow = Prisma.WmsRestockRequestGetPayload<{ select: typeof REQUEST }>;

const TRANSFER = {
  id: true,
  trNo: true,
  restockRequestId: true,
  sourceWarehouseId: true,
  destWarehouseId: true,
  status: true,
  dispatchedAt: true,
  dispatchedBy: true,
  etaAt: true,
  receivedAt: true,
  receivedBy: true,
  tripId: true,
  appDriverTrip: true,
  departedAt: true,
  dropCustodyStatus: true,
  reason: true,
  origin: true,
  completedAt: true,
  completedBy: true,
  cancelledAt: true,
  cancelledBy: true,
  cancelReason: true,
  createdAt: true,
  version: true,
  lines: { orderBy: { lineNo: 'asc' } },
  packages: { orderBy: { boxNo: 'asc' } },
} as const satisfies Prisma.WmsTransferSelect;
export type TransferRow = Prisma.WmsTransferGetPayload<{ select: typeof TRANSFER }>;

/** Only place that touches restock requests and transfers. */
export class RestockRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-76 #74: restock requests (entered = submitted, decided = approved, rejected or cancelled). */
  async slaRows(scope: 'ALL' | readonly string[], gte: Date, lt: Date): Promise<SlaRow[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsRestockRequest.findMany({
        where: {
          ...(scope === 'ALL' ? {} : { destWarehouseId: { in: [...scope] } }),
          submittedAt: { not: null },
          OR: [{ status: 'PENDING_APPROVAL' }, { submittedAt: { gte, lt } }],
        },
        select: {
          submittedAt: true,
          decidedAt: true,
          closedAt: true,
          updatedAt: true,
          status: true,
        },
      }),
    );
    return rows.map((r) => ({
      enteredAt: r.submittedAt ?? r.updatedAt,
      decidedAt:
        r.status === 'PENDING_APPROVAL' ? null : (r.decidedAt ?? r.closedAt ?? r.updatedAt),
    }));
  }

  request(id: string, tx?: Tx): Promise<RequestRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsRestockRequest.findUnique({ where: { id }, select: REQUEST }),
    );
  }

  /** D-62 gate: approved / partly received PROCUREMENT requests of one warehouse (the "PO"). */
  openProcurement(q: {
    warehouseId: string;
    vendorId?: string;
    q?: string;
    limit: number;
  }): Promise<RequestRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsRestockRequest.findMany({
        where: {
          type: 'PROCUREMENT',
          destWarehouseId: q.warehouseId,
          status: { in: ['APPROVED', 'PARTIALLY_RECEIVED'] },
          ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
          ...(q.q === undefined || q.q === ''
            ? {}
            : {
                OR: [
                  { requestNo: { contains: q.q.toUpperCase() } },
                  { poNo: { contains: q.q.toUpperCase() } },
                ],
              }),
        },
        select: REQUEST,
        orderBy: { createdAt: 'desc' },
        take: q.limit,
      }),
    );
  }

  /**
   * D-74 §10 prefill: last PO price per SKU from this vendor.
   * shortcut: scans the vendor's priced PO lines (no vendor index); add (vendorId, poIssuedAt) if POs grow past ~50k.
   */
  /** D-74 dashboards: requests waiting for an approver. */
  pendingApproval(scope: 'ALL' | readonly string[], warehouseId?: string) {
    return this.db.wmsRestockRequest.count({
      where: {
        status: 'PENDING_APPROVAL',
        ...(warehouseId !== undefined
          ? { destWarehouseId: warehouseId }
          : scope === 'ALL'
            ? {}
            : { destWarehouseId: { in: [...scope] } }),
      },
    });
  }

  async lastPrices(vendorId: string, variantIds: readonly string[]) {
    const rows = await this.db.$queryRaw<
      { variantId: string; unitPrice: Prisma.Decimal; poNo: string; poIssuedAt: Date | null }[]
    >(Prisma.sql`
      SELECT DISTINCT ON (l."variantId") l."variantId", l."unitPrice", r."poNo", r."poIssuedAt"
      FROM "warehouse_restock_lines" l JOIN "warehouse_restock_requests" r ON r."id" = l."requestId"
      WHERE r."vendorId" = ${vendorId}::uuid AND r."poNo" IS NOT NULL AND l."unitPrice" IS NOT NULL
        AND l."variantId" = ANY(${[...variantIds]}::uuid[])
      ORDER BY l."variantId", r."poIssuedAt" DESC NULLS LAST`);
    return new Map(rows.map((r) => [r.variantId, r]));
  }

  /**
   * D-76 K5 cost: last accepted PO rate (ex-GST) per node × SKU. Key `${warehouseId}:${variantId}`
   * → rupees as text.
   */
  async lastCosts(
    warehouseIds: readonly string[],
    variantIds: readonly string[],
  ): Promise<Map<string, string>> {
    if (warehouseIds.length === 0 || variantIds.length === 0) return new Map();
    const rows = await this.db.$queryRaw<
      { warehouseId: string; variantId: string; unitPrice: string }[]
    >(Prisma.sql`
      SELECT DISTINCT ON (r."destWarehouseId", l."variantId") r."destWarehouseId" AS "warehouseId", l."variantId", l."unitPrice"::text AS "unitPrice"
      FROM "warehouse_restock_lines" l JOIN "warehouse_restock_requests" r ON r."id" = l."requestId"
      WHERE r."type" = 'PROCUREMENT' AND r."poNo" IS NOT NULL AND l."unitPrice" IS NOT NULL AND l."acceptedQty" > 0
        AND r."destWarehouseId" = ANY(${[...warehouseIds]}::uuid[]) AND l."variantId" = ANY(${[...variantIds]}::uuid[])
      ORDER BY r."destWarehouseId", l."variantId", r."poIssuedAt" DESC NULLS LAST, r."createdAt" DESC`);
    return new Map(rows.map((r) => [`${r.warehouseId}:${r.variantId}`, r.unitPrice]));
  }

  /** D-74: PO numbers of requests (gate lists). */
  async poNumbers(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await withPrismaErrors(() =>
      this.db.wmsRestockRequest.findMany({
        where: { id: { in: [...new Set(ids)] }, poNo: { not: null } },
        select: { id: true, poNo: true },
      }),
    );
    return new Map(rows.map((r) => [r.id, r.poNo ?? '']));
  }

  /** D-79 P6: the PO made from one vendor quotation (`vq:<id>`). */
  requestBySource(sourceRef: string): Promise<RequestRow | null> {
    return withPrismaErrors(() =>
      this.db.wmsRestockRequest.findUnique({ where: { sourceRef }, select: REQUEST }),
    );
  }

  /**
   * D-79 P6 vendor PO list (index vendorId, createdAt DESC): submitted POs plus drafts made from
   * the vendor's quotations; keyset on id after (createdAt, id) DESC; limit + 1 rows.
   */
  vendorRequests(vendorId: string, q: { limit: number; cursor?: string; status?: string }) {
    return withPrismaErrors(() =>
      this.db.wmsRestockRequest.findMany({
        where: {
          vendorId,
          type: 'PROCUREMENT',
          ...(q.status === undefined
            ? { OR: [{ status: { not: 'DRAFT' } }, { sourceRef: { not: null } }] }
            : { status: q.status as RequestRow['status'] }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
        ...(q.cursor === undefined ? {} : { cursor: { id: q.cursor }, skip: 1 }),
        select: REQUEST,
      }),
    );
  }

  async lockRequest(tx: Tx, id: string): Promise<RequestRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_restock_requests" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.request(id, tx);
  }

  createRequest(tx: Tx, data: Prisma.WmsRestockRequestUncheckedCreateInput) {
    return tx.wmsRestockRequest.create({ data, select: REQUEST });
  }

  async updateRequest(
    tx: Tx,
    id: string,
    data: Prisma.WmsRestockRequestUncheckedUpdateInput,
  ): Promise<RequestRow> {
    return tx.wmsRestockRequest.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: REQUEST,
    });
  }

  async replaceLines(
    tx: Tx,
    requestId: string,
    lines: Omit<Prisma.WmsRestockLineCreateManyInput, 'requestId'>[],
  ): Promise<void> {
    await tx.wmsRestockLine.deleteMany({ where: { requestId } });
    await tx.wmsRestockLine.createMany({ data: lines.map((l) => ({ ...l, requestId })) });
  }

  async updateLine(
    tx: Tx,
    requestId: string,
    variantId: string,
    data: Prisma.WmsRestockLineUncheckedUpdateInput,
  ) {
    await tx.wmsRestockLine.update({
      where: { requestId_variantId: { requestId, variantId } },
      data,
      select: { requestId: true },
    });
  }

  private requestsWhere(scope: WarehouseScope, q: RequestFilter): Prisma.WmsRestockRequestWhereInput {
    const term = q.q?.trim().toUpperCase();
    return {
      ...(q.priority === undefined ? {} : { priority: q.priority }),
      ...(q.createdBy === undefined ? {} : { createdBy: q.createdBy }),
      ...(term === undefined || term === ''
        ? {}
        : { AND: [{ OR: [{ requestNo: { startsWith: term } }, { poNo: { startsWith: term } }] }] }),
      ...(q.warehouseId !== undefined
        ? { OR: [{ destWarehouseId: q.warehouseId }, { sourceWarehouseId: q.warehouseId }] }
        : scope === 'ALL'
          ? {}
          : {
              OR: [
                { destWarehouseId: { in: [...scope] } },
                { sourceWarehouseId: { in: [...scope] } },
              ],
            }),
      ...(q.month === undefined ? {} : { periodMonth: new Date(`${q.month}-01T00:00:00.000Z`) }),
      ...(q.status === undefined ? {} : { status: q.status as RequestRow['status'] }),
      ...(q.type === undefined ? {} : { type: q.type as RequestRow['type'] }),
    };
  }

  requests(
    scope: WarehouseScope,
    q: RequestFilter & { cursor?: string; limit: number; offset: number | null },
  ) {
    return withPrismaErrors(() =>
      this.db.wmsRestockRequest.findMany({
        where: {
          ...this.requestsWhere(scope, q),
          ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
        },
        select: REQUEST,
        orderBy: { id: 'desc' },
        take: q.limit + 1,
        ...(q.offset === null ? {} : { skip: q.offset }),
      }),
    );
  }

  /** Exact count up to 10,001 (numbered pager). */
  countRequests(scope: WarehouseScope, q: RequestFilter) {
    return withPrismaErrors(() =>
      this.db.wmsRestockRequest.count({ where: this.requestsWhere(scope, q), take: 10_001 }),
    );
  }

  /** D-78 C32: ETA of the newest shipment of each transfer request. */
  async etaByRequest(ids: readonly string[]): Promise<Map<string, Date | null>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db.wmsTransfer.findMany({
      where: { restockRequestId: { in: [...ids] } },
      select: { restockRequestId: true, etaAt: true },
      orderBy: { dispatchedAt: 'asc' },
    });
    return new Map(rows.map((r) => [r.restockRequestId ?? '', r.etaAt]));
  }

  /** D-78 N16: request + PO figures of one plan month (scope = destination warehouses). */
  async requestKpis(scope: WarehouseScope, warehouseId: string | undefined, month: Date, prevMonth: Date) {
    const wh =
      warehouseId !== undefined
        ? Prisma.sql`AND r."destWarehouseId" = ${warehouseId}::uuid`
        : scope === 'ALL'
          ? Prisma.empty
          : Prisma.sql`AND r."destWarehouseId" = ANY(${[...scope]}::uuid[])`;
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<
        {
          total: number; draft: number; underReview: number; approved: number; rejected: number; previous: number;
          created: number; inTransit: number; received: number; cancelled: number; expectedNext7d: number; pendingValue: string;
        }[]
      >`
        SELECT
          count(*) FILTER (WHERE m)::int AS "total",
          count(*) FILTER (WHERE m AND s = 'DRAFT')::int AS "draft",
          count(*) FILTER (WHERE m AND s = 'PENDING_APPROVAL')::int AS "underReview",
          count(*) FILTER (WHERE m AND s IN ('APPROVED','IN_TRANSIT','PARTIALLY_RECEIVED','RECEIVED','CLOSED'))::int AS "approved",
          count(*) FILTER (WHERE m AND s = 'REJECTED')::int AS "rejected",
          count(*) FILTER (WHERE NOT m)::int AS "previous",
          count(*) FILTER (WHERE m AND "poNo" IS NOT NULL)::int AS "created",
          count(*) FILTER (WHERE m AND "poNo" IS NOT NULL AND s IN ('IN_TRANSIT','PARTIALLY_RECEIVED'))::int AS "inTransit",
          count(*) FILTER (WHERE m AND "poNo" IS NOT NULL AND s IN ('RECEIVED','CLOSED'))::int AS "received",
          count(*) FILTER (WHERE m AND "poNo" IS NOT NULL AND s = 'CANCELLED')::int AS "cancelled",
          count(*) FILTER (WHERE s IN ('APPROVED','IN_TRANSIT','PARTIALLY_RECEIVED') AND "requiredBy" >= CURRENT_DATE AND "requiredBy" < CURRENT_DATE + 7)::int AS "expectedNext7d",
          COALESCE(sum(value) FILTER (WHERE m AND s = 'PENDING_APPROVAL'), 0)::text AS "pendingValue"
        FROM (
          SELECT r."status"::text AS s, r."poNo", r."requiredBy", r."periodMonth" = ${month}::date AS m,
            (SELECT sum(l."requestedQty" * l."unitPrice") FROM "warehouse_restock_lines" l WHERE l."requestId" = r."id") AS value
          FROM "warehouse_restock_requests" r
          WHERE (r."periodMonth" IN (${month}::date, ${prevMonth}::date)
            OR r."status"::text IN ('APPROVED','IN_TRANSIT','PARTIALLY_RECEIVED')) ${wh}
        ) x
        WHERE true`,
    );
    return rows[0];
  }

  transfer(id: string, tx?: Tx): Promise<TransferRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsTransfer.findUnique({ where: { id }, select: TRANSFER }),
    );
  }

  // ── D-67 Phase 7: transfers on TRANSFER trips ──

  /** Locks transfers in id order (trip planning). */
  async lockTransfers(tx: Tx, ids: readonly string[]): Promise<TransferRow[]> {
    const sorted = [...ids].sort();
    for (const id of sorted)
      await tx.$queryRaw`SELECT 1 FROM "warehouse_transfers" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsTransfer.findMany({ where: { id: { in: sorted } }, select: TRANSFER });
  }

  async attachTrip(tx: Tx, ids: readonly string[], tripId: string, appDriverTrip: boolean) {
    await tx.wmsTransfer.updateMany({
      where: { id: { in: [...ids] } },
      data: { tripId, appDriverTrip },
    });
  }

  /** A cancelled trip releases its (not yet departed) transfers. */
  async detachTrip(tx: Tx, tripId: string) {
    await tx.wmsTransfer.updateMany({
      where: { tripId, departedAt: null },
      data: { tripId: null, appDriverTrip: false, dropCustodyStatus: 'NONE', dropCustodyId: null },
    });
  }

  async setTripDriver(tx: Tx, tripId: string, appDriverTrip: boolean) {
    await tx.wmsTransfer.updateMany({ where: { tripId }, data: { appDriverTrip } });
  }

  /** D-77: the trip leaves — READY transfers go IN_TRANSIT (legacy rows already are). */
  async markDeparted(tx: Tx, tripId: string) {
    await tx.wmsTransfer.updateMany({
      where: { tripId },
      data: { departedAt: new Date(), status: 'IN_TRANSIT', version: { increment: 1 } },
    });
  }

  /** D-77: issued document (with e-way state) of each transfer. */
  async issuedDocs(tx: Tx, transferIds: readonly string[]) {
    return tx.wmsTransferDoc.findMany({
      where: { transferId: { in: [...transferIds] }, status: 'ISSUED' },
      select: { transferId: true, docNo: true, ewayRequired: true, ewayNo: true },
    });
  }

  /** D-77: request created from an engine suggestion (transfer origin). */
  async fromSuggestion(tx: Tx, restockRequestId: string): Promise<boolean> {
    const n = await tx.wmsReplenishmentSuggestion.count({ where: { restockRequestId } });
    return n > 0;
  }

  async setDropCustody(
    tx: Tx,
    tripId: string,
    destWarehouseId: string,
    status: string,
    custodyId: string | null,
  ) {
    await tx.wmsTransfer.updateMany({
      where: { tripId, destWarehouseId, status: { in: ['IN_TRANSIT', 'PARTIALLY_RECEIVED'] } },
      data: { dropCustodyStatus: status, dropCustodyId: custodyId },
    });
  }

  forTrip(tripId: string, tx?: Tx): Promise<TransferRow[]> {
    return (tx ?? this.db).wmsTransfer.findMany({
      where: { tripId },
      select: TRANSFER,
      orderBy: { trNo: 'asc' },
    });
  }

  async replacePackages(
    tx: Tx,
    transferId: string,
    rows: readonly Omit<Prisma.WmsTransferPackageCreateManyInput, 'transferId'>[],
  ) {
    await tx.wmsTransferPackage.deleteMany({ where: { transferId } });
    await tx.wmsTransferPackage.createMany({ data: rows.map((r) => ({ ...r, transferId })) });
  }

  async lockTransfer(tx: Tx, id: string): Promise<TransferRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_transfers" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.transfer(id, tx);
  }

  createTransfer(
    tx: Tx,
    data: Omit<Prisma.WmsTransferUncheckedCreateInput, 'lines'>,
    lines: Omit<Prisma.WmsTransferLineCreateManyInput, 'transferId'>[],
  ) {
    return tx.wmsTransfer.create({
      data: { ...data, lines: { createMany: { data: lines } } },
      select: TRANSFER,
    });
  }

  async updateTransfer(tx: Tx, id: string, data: Prisma.WmsTransferUncheckedUpdateInput) {
    return tx.wmsTransfer.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: TRANSFER,
    });
  }

  /** D-77: units the scan / claim flows account for (guarded in the caller under the row lock). */
  async updateTransferLine(
    tx: Tx,
    transferId: string,
    lineNo: number,
    data: Prisma.WmsTransferLineUncheckedUpdateInput,
  ) {
    await tx.wmsTransferLine.update({
      where: { transferId_lineNo: { transferId, lineNo } },
      data,
      select: { transferId: true },
    });
  }

  async receiveTransferLine(tx: Tx, transferId: string, lineNo: number, qty: number) {
    await tx.wmsTransferLine.update({
      where: { transferId_lineNo: { transferId, lineNo } },
      data: { receivedQty: { increment: qty } },
      select: { transferId: true },
    });
  }

  transfers(
    scope: WarehouseScope,
    q: {
      status?: string;
      warehouseId?: string;
      direction?: 'in' | 'out';
      sourceWarehouseId?: string;
      destWarehouseId?: string;
      q?: string;
      from?: Date;
      to?: Date;
      cursor?: string;
      limit: number;
      /** D-78 C47: REFILL (from a restock request) or the origin (MANUAL · RULE · ENGINE). */
      type?: string;
    },
  ) {
    const own =
      q.warehouseId !== undefined
        ? q.direction === 'out'
          ? { sourceWarehouseId: q.warehouseId }
          : q.direction === 'in'
            ? { destWarehouseId: q.warehouseId }
            : { OR: [{ sourceWarehouseId: q.warehouseId }, { destWarehouseId: q.warehouseId }] }
        : scope === 'ALL'
          ? {}
          : {
              OR: [
                { sourceWarehouseId: { in: [...scope] } },
                { destWarehouseId: { in: [...scope] } },
              ],
            };
    return withPrismaErrors(() =>
      this.db.wmsTransfer.findMany({
        where: {
          AND: [
            own,
            q.sourceWarehouseId === undefined ? {} : { sourceWarehouseId: q.sourceWarehouseId },
            q.destWarehouseId === undefined ? {} : { destWarehouseId: q.destWarehouseId },
            q.q === undefined ? {} : { trNo: { startsWith: q.q.toUpperCase() } },
            q.from === undefined ? {} : { createdAt: { gte: q.from } },
            q.to === undefined ? {} : { createdAt: { lt: q.to } },
            q.type === undefined
              ? {}
              : q.type === 'REFILL'
                ? { restockRequestId: { not: null } }
                : { restockRequestId: null, origin: q.type },
          ],
          ...(q.status === undefined ? {} : { status: q.status as TransferRow['status'] }),
          ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
        },
        select: TRANSFER,
        orderBy: { id: 'desc' },
        take: q.limit + 1,
      }),
    );
  }

  /** In-transit transfer units to a warehouse with ETA ≤ `until` (ATP pipeline). */
  async pipeline(warehouseIds: readonly string[] | 'ALL', until: Date) {
    return this.db.$queryRaw<{ destWarehouseId: string; variantId: string; qty: number }[]>`
      SELECT t."destWarehouseId", l."variantId", sum(l."qty" - l."receivedQty")::int AS qty
      FROM "warehouse_transfer_lines" l JOIN "warehouse_transfers" t ON t."id" = l."transferId"
      WHERE t."status" IN ('PICKING', 'READY', 'IN_TRANSIT', 'PARTIALLY_RECEIVED') AND COALESCE(t."etaAt", now()) <= ${until}
      ${warehouseIds === 'ALL' ? Prisma.empty : Prisma.sql`AND t."destWarehouseId" = ANY(${[...warehouseIds]}::uuid[])`}
      GROUP BY 1, 2`;
  }

  /** D-78 N03: the caller's requests in the approvals inbox. */
  inboxRows(f: InboxFilter, take: number): Promise<InboxRow[]> {
    return this.db.$queryRaw<InboxRow[]>(inboxSql(Prisma.sql`SELECT 'RESTOCK'::text AS subject, q."id", q."requestNo" AS "refNo",
        ('Refill request · ' || q."type"::text) AS title, q."submittedBy" AS "requestedBy", q."submittedAt" AS "requestedAt",
        (CASE q."status"::text WHEN 'PENDING_APPROVAL' THEN 'PENDING' WHEN 'REJECTED' THEN 'REJECTED' WHEN 'CANCELLED' THEN 'CANCELLED'
          WHEN 'DRAFT' THEN 'REJECTED' ELSE 'APPROVED' END) AS status,
        q."decidedAt", q."destWarehouseId" AS "warehouseId", ('stock/restock-requests/' || q."id") AS "deepLink"
      FROM "warehouse_restock_requests" q WHERE q."submittedBy" IS NOT NULL`, f, take));
  }
}
