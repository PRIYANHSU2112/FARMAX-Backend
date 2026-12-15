import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';

import { type InboxFilter, type InboxRow, inboxSql } from '../approvals/index.js';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';
import { EXPIRY_BUCKETS, type ExpiryBucket } from './quarantine.rules.js';

export type HoldRow = Prisma.WmsQualityHoldGetPayload<object>;
export type InvestigationRow = Prisma.WmsInvestigationGetPayload<object>;
const WO = { lines: { orderBy: { lineNo: 'asc' } } } as const satisfies Prisma.WmsWriteOffInclude;
export type WriteOffRow = Prisma.WmsWriteOffGetPayload<{ include: typeof WO }>;
const RTV = { lines: { orderBy: { lineNo: 'asc' } } } as const satisfies Prisma.WmsVendorReturnInclude;
export type VendorReturnRow = Prisma.WmsVendorReturnGetPayload<{ include: typeof RTV }>;

export interface ExpiryRow {
  positionId: string;
  warehouseId: string;
  variantId: string;
  batchId: string;
  binId: string | null;
  ownerType: string;
  vendorId: string | null;
  expiryDate: Date;
  available: number;
  qcHold: number;
  reserved: number;
  quarantined: number;
  damaged: number;
  expired: number;
  onHand: number;
  batchNo: string;
  batchVendorId: string | null;
  sku: string;
  name: string;
  packLabel: string;
}

const OPEN_WO = ['DRAFT', 'PENDING_QA', 'PENDING_FINANCE', 'APPROVED'] as const;
const OPEN_RTV = ['DRAFT', 'APPROVED'] as const;
const OPEN_HOLD = ['ACTIVE', 'UNDER_INVESTIGATION', 'DISPOSITION_PENDING'] as const;
const PHYS = `(p."qcHold"+p."available"+p."reserved"+p."picked"+p."packed"+p."quarantined"+p."damaged"+p."expired"+p."returned")`;
const TODAY = Prisma.sql`(now() AT TIME ZONE 'Asia/Kolkata')::date`;

const whIn = (scope: WarehouseScope, warehouseId?: string) =>
  warehouseId !== undefined
    ? { warehouseId }
    : scope === 'ALL'
      ? {}
      : { warehouseId: { in: [...scope] } };
const sqlScope = (scope: WarehouseScope, col: string, warehouseId?: string) =>
  warehouseId !== undefined
    ? Prisma.sql`AND ${Prisma.raw(col)} = ${warehouseId}::uuid`
    : scope === 'ALL'
      ? Prisma.empty
      : Prisma.sql`AND ${Prisma.raw(col)} = ANY(${[...scope]}::uuid[])`;
const page = (cursor: string | undefined, limit: number) => ({
  ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
  orderBy: { id: 'desc' as const },
  take: limit + 1,
});

/** D-77 W14 persistence. Locks: hold / document row FOR UPDATE, then stock positions (engine). */
export class QuarantineRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  // ── holds ──

  createHold(tx: Tx, data: Prisma.WmsQualityHoldUncheckedCreateInput): Promise<HoldRow> {
    return tx.wmsQualityHold.create({ data });
  }

  hold(id: string, tx?: Tx): Promise<HoldRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsQualityHold.findUnique({ where: { id } }));
  }

  async lockHold(tx: Tx, id: string): Promise<HoldRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_quality_holds" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsQualityHold.findUnique({ where: { id } });
  }

  /** W10.01: open holds raised by cold excursions at a warehouse. */
  excursionHoldCount(warehouseId: string): Promise<number> {
    return this.db.wmsQualityHold.count({ where: { warehouseId, source: 'EXCURSION', status: { in: [...OPEN_HOLD] } } });
  }

  /** Holds an investigation covers (cold excursion), locked in id order. */
  async lockHoldsOf(tx: Tx, investigationId: string): Promise<HoldRow[]> {
    const ids = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "warehouse_quality_holds"
      WHERE "investigationId" = ${investigationId}::uuid ORDER BY "id" FOR UPDATE`;
    return ids.length === 0 ? [] : tx.wmsQualityHold.findMany({ where: { id: { in: ids.map((r) => r.id) } }, orderBy: { id: 'asc' } });
  }
  /** Attach the excursion's investigation to its still-active holds. */
  async attachInvestigation(tx: Tx, holdIds: readonly string[], investigationId: string): Promise<number> {
    if (holdIds.length === 0) return 0;
    const r = await tx.$executeRaw`UPDATE "warehouse_quality_holds" SET "investigationId" = ${investigationId}::uuid,
      "status" = 'UNDER_INVESTIGATION', "version" = "version" + 1
      WHERE "id" = ANY(${[...holdIds]}::uuid[]) AND "status" = 'ACTIVE'`;
    return r;
  }

  async updateHold(tx: Tx, id: string, data: Prisma.WmsQualityHoldUncheckedUpdateInput): Promise<void> {
    await tx.wmsQualityHold.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  holds(
    scope: WarehouseScope,
    q: { warehouseId?: string; status?: string; reasonCode?: string; batchId?: string; q?: string; cursor?: string; limit: number },
  ): Promise<HoldRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsQualityHold.findMany({
        where: {
          ...whIn(scope, q.warehouseId),
          ...(q.status === undefined
            ? {}
            : q.status === 'OPEN'
              ? { status: { in: [...OPEN_HOLD] } }
              : { status: q.status as HoldRow['status'] }),
          ...(q.reasonCode === undefined ? {} : { reasonCode: q.reasonCode }),
          ...(q.batchId === undefined ? {} : { batchId: q.batchId }),
          ...(q.q === undefined ? {} : { holdNo: { startsWith: q.q.toUpperCase() } }),
        },
        ...page(q.cursor, q.limit),
      }),
    );
  }

  /** Open W14 holds of a batch at a warehouse (the generic release defers to them). */
  async openHoldCount(warehouseId: string, batchId: string, tx?: Tx): Promise<number> {
    return (tx ?? this.db).wmsQualityHold.count({
      where: { warehouseId, batchId, status: { in: [...OPEN_HOLD] } },
    });
  }

  holdByDisposition(tx: Tx, dispositionId: string): Promise<HoldRow | null> {
    return tx.wmsQualityHold.findFirst({ where: { dispositionId } });
  }

  // ── investigations ──

  createInvestigation(tx: Tx, data: Prisma.WmsInvestigationUncheckedCreateInput): Promise<InvestigationRow> {
    return tx.wmsInvestigation.create({ data });
  }

  investigation(id: string, tx?: Tx): Promise<InvestigationRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsInvestigation.findUnique({ where: { id } }));
  }

  async lockInvestigation(tx: Tx, id: string): Promise<InvestigationRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_investigations" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsInvestigation.findUnique({ where: { id } });
  }

  async updateInvestigation(tx: Tx, id: string, data: Prisma.WmsInvestigationUncheckedUpdateInput): Promise<void> {
    await tx.wmsInvestigation.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  investigations(
    scope: WarehouseScope,
    q: { warehouseId?: string; status?: string; source?: string; cursor?: string; limit: number },
  ): Promise<InvestigationRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsInvestigation.findMany({
        where: {
          ...whIn(scope, q.warehouseId),
          ...(q.status === undefined ? {} : { status: q.status as InvestigationRow['status'] }),
          ...(q.source === undefined ? {} : { source: q.source }),
        },
        ...page(q.cursor, q.limit),
      }),
    );
  }

  // ── write-offs ──

  createWriteOff(tx: Tx, data: Prisma.WmsWriteOffUncheckedCreateInput): Promise<{ id: string }> {
    return tx.wmsWriteOff.create({ data, select: { id: true } });
  }

  writeOff(id: string, tx?: Tx): Promise<WriteOffRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsWriteOff.findUnique({ where: { id }, include: WO }));
  }

  async lockWriteOff(tx: Tx, id: string): Promise<WriteOffRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_write_offs" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsWriteOff.findUnique({ where: { id }, include: WO });
  }

  async updateWriteOff(tx: Tx, id: string, data: Prisma.WmsWriteOffUncheckedUpdateInput): Promise<void> {
    await tx.wmsWriteOff.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  writeOffs(
    scope: WarehouseScope,
    q: { warehouseId?: string; status?: string; source?: string; batchId?: string; cursor?: string; limit: number },
  ): Promise<WriteOffRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsWriteOff.findMany({
        where: {
          ...whIn(scope, q.warehouseId),
          ...(q.status === undefined ? {} : { status: q.status as WriteOffRow['status'] }),
          ...(q.source === undefined ? {} : { source: q.source }),
          ...(q.batchId === undefined ? {} : { batchId: q.batchId }),
        },
        include: WO,
        ...page(q.cursor, q.limit),
      }),
    );
  }

  // ── returns to vendor ──

  createVendorReturn(tx: Tx, data: Prisma.WmsVendorReturnUncheckedCreateInput): Promise<{ id: string }> {
    return tx.wmsVendorReturn.create({ data, select: { id: true } });
  }

  vendorReturn(id: string, tx?: Tx): Promise<VendorReturnRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsVendorReturn.findUnique({ where: { id }, include: RTV }));
  }

  async lockVendorReturn(tx: Tx, id: string): Promise<VendorReturnRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_vendor_returns" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsVendorReturn.findUnique({ where: { id }, include: RTV });
  }

  async updateVendorReturn(tx: Tx, id: string, data: Prisma.WmsVendorReturnUncheckedUpdateInput): Promise<void> {
    await tx.wmsVendorReturn.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  vendorReturns(
    scope: WarehouseScope,
    q: { warehouseId?: string; status?: string; vendorId?: string; source?: string; cursor?: string; limit: number },
  ): Promise<VendorReturnRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsVendorReturn.findMany({
        where: {
          ...whIn(scope, q.warehouseId),
          ...(q.status === undefined ? {} : { status: q.status as VendorReturnRow['status'] }),
          ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
          ...(q.source === undefined ? {} : { source: q.source }),
        },
        include: RTV,
        ...page(q.cursor, q.limit),
      }),
    );
  }

  /** D-77 W20.01 queue: approved returns to vendor above the e-way threshold, not dispatched yet. */
  rtvAwaitingEway(
    scope: WarehouseScope,
    f: { warehouseId?: string; q?: string; thresholdPaise: number },
    limit: number,
    after: { at: Date; id: string } | null,
  ) {
    return withPrismaErrors(() =>
      this.db.wmsVendorReturn.findMany({
        where: {
          AND: [
            whIn(scope, f.warehouseId),
            { status: 'APPROVED', valuePaise: { gt: BigInt(f.thresholdPaise) } },
            f.q === undefined ? {} : { rtvNo: { contains: f.q, mode: 'insensitive' } },
            after === null
              ? {}
              : { OR: [{ createdAt: { lt: after.at } }, { createdAt: after.at, id: { lt: after.id } }] },
          ],
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: { id: true, rtvNo: true, warehouseId: true, valuePaise: true, createdAt: true },
      }),
    );
  }

  /** Units of these positions already promised to an open write-off or return (positions locked by the caller). */
  async claimed(tx: Tx, positionIds: readonly string[]): Promise<Map<string, number>> {
    if (positionIds.length === 0) return new Map();
    const rows = await tx.$queryRaw<{ positionId: string; qty: number }[]>`
      SELECT "positionId", sum("qty")::int AS qty FROM (
        SELECT l."positionId", l."qty" FROM "warehouse_write_off_lines" l
        JOIN "warehouse_write_offs" w ON w."id" = l."writeOffId"
        WHERE l."positionId" = ANY(${[...positionIds]}::uuid[]) AND w."status"::text = ANY(${[...OPEN_WO]})
        UNION ALL
        SELECT l."positionId", l."qty" FROM "warehouse_vendor_return_lines" l
        JOIN "warehouse_vendor_returns" r ON r."id" = l."vendorReturnId"
        WHERE l."positionId" = ANY(${[...positionIds]}::uuid[]) AND r."status"::text = ANY(${[...OPEN_RTV]})
      ) x GROUP BY "positionId"`;
    return new Map(rows.map((r) => [r.positionId, r.qty]));
  }

  // ── expiry (W14.04 / W14.05) ──

  expiry(
    scope: WarehouseScope,
    f: { warehouseId?: string; bucket: ExpiryBucket; ownerType?: string; q?: string },
    p: { limit: number; after: readonly unknown[] | null },
  ): Promise<ExpiryRow[]> {
    const range =
      f.bucket === 'expired'
        ? Prisma.sql`AND p."expiryDate" < ${TODAY}`
        : Prisma.sql`AND p."expiryDate" >= ${TODAY} + ${EXPIRY_BUCKETS[f.bucket][0]}::int AND p."expiryDate" <= ${TODAY} + ${EXPIRY_BUCKETS[f.bucket][1]}::int`;
    const [afterDate, afterId] = p.after ?? [];
    return withPrismaErrors(
      () => this.db.$queryRaw<ExpiryRow[]>`
        SELECT p."id" AS "positionId", p."warehouseId", p."variantId", p."batchId", p."binId",
          p."ownerType"::text AS "ownerType", p."vendorId", p."expiryDate",
          p."available", p."qcHold", (p."reserved" + p."picked" + p."packed")::int AS reserved,
          p."quarantined", p."damaged", p."expired", ${Prisma.raw(PHYS)}::int AS "onHand",
          b."batchNo", b."vendorId" AS "batchVendorId", v."sku", v."name", v."packLabel"
        FROM "warehouse_stock_positions" p
        JOIN "warehouse_batches" b ON b."id" = p."batchId"
        JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
        WHERE ${Prisma.raw(PHYS)} > 0 ${range} ${sqlScope(scope, 'p."warehouseId"', f.warehouseId)}
          ${f.ownerType === undefined ? Prisma.empty : Prisma.sql`AND p."ownerType" = ${f.ownerType}::"WmsOwnerType"`}
          ${f.q === undefined ? Prisma.empty : Prisma.sql`AND (v."searchText" ILIKE ${`%${f.q.toLowerCase()}%`} OR lower(b."batchNo") LIKE ${`%${f.q.toLowerCase()}%`})`}
          ${typeof afterDate === 'string' && typeof afterId === 'string' ? Prisma.sql`AND (p."expiryDate", p."id") > (${afterDate}::date, ${afterId}::uuid)` : Prisma.empty}
        ORDER BY p."expiryDate", p."id" LIMIT ${p.limit + 1}`,
    );
  }

  /** Recall trace (internal): units of a batch per warehouse by status, and on the way between warehouses. */
  async batchStock(batchId: string) {
    const [warehouses, [t]] = await Promise.all([
      this.db.$queryRaw<{ warehouseId: string; available: number; qcHold: number; reserved: number; quarantined: number; damaged: number; expired: number; returned: number; onHand: number }[]>`
        SELECT p."warehouseId", sum(p."available")::int AS available, sum(p."qcHold")::int AS "qcHold",
          sum(p."reserved" + p."picked" + p."packed")::int AS reserved, sum(p."quarantined")::int AS quarantined,
          sum(p."damaged")::int AS damaged, sum(p."expired")::int AS expired, sum(p."returned")::int AS returned,
          sum(${Prisma.raw(PHYS)})::int AS "onHand"
        FROM "warehouse_stock_positions" p WHERE p."batchId" = ${batchId}::uuid
        GROUP BY p."warehouseId" HAVING sum(${Prisma.raw(PHYS)}) > 0`,
      this.db.$queryRaw<{ inTransit: number }[]>`
        SELECT COALESCE(sum(l."qty" - l."receivedQty" - l."claimedQty"), 0)::int AS "inTransit"
        FROM "warehouse_transfer_lines" l JOIN "warehouse_transfers" t ON t."id" = l."transferId"
        WHERE l."batchId" = ${batchId}::uuid AND t."status" IN ('READY', 'IN_TRANSIT', 'PARTIALLY_RECEIVED')`,
    ]);
    return { batchId, warehouses, inTransit: t?.inTransit ?? 0 };
  }

  // ── dashboard (W14.01) ──

  async kpis(scope: WarehouseScope, warehouseId?: string) {
    const ps = sqlScope(scope, 'p."warehouseId"', warehouseId);
    const hs = sqlScope(scope, '"warehouseId"', warehouseId);
    const [[e], [d], reasons] = await Promise.all([
      this.db.$queryRaw<{ d0: number; d31: number; d61: number; expiredUnits: number; expiredBatches: number; recalled: number }[]>`
        SELECT
          COALESCE(sum(p."available") FILTER (WHERE p."expiryDate" BETWEEN ${TODAY} AND ${TODAY} + 30), 0)::int AS d0,
          COALESCE(sum(p."available") FILTER (WHERE p."expiryDate" BETWEEN ${TODAY} + 31 AND ${TODAY} + 60), 0)::int AS d31,
          COALESCE(sum(p."available") FILTER (WHERE p."expiryDate" BETWEEN ${TODAY} + 61 AND ${TODAY} + 90), 0)::int AS d61,
          COALESCE(sum(${Prisma.raw(PHYS)}) FILTER (WHERE p."expiryDate" < ${TODAY}), 0)::int AS "expiredUnits",
          count(DISTINCT p."batchId") FILTER (WHERE p."expiryDate" < ${TODAY} AND ${Prisma.raw(PHYS)} > 0)::int AS "expiredBatches",
          (SELECT count(DISTINCT p2."batchId")::int FROM "warehouse_stock_positions" p2
             JOIN "warehouse_batches" b ON b."id" = p2."batchId"
             WHERE b."qualityState" = 'RECALLED' AND ${Prisma.raw(PHYS.replaceAll('p.', 'p2.'))} > 0 ${sqlScope(scope, 'p2."warehouseId"', warehouseId)}) AS recalled
        FROM "warehouse_stock_positions" p
        WHERE p."expiryDate" <= ${TODAY} + 90 ${ps}`,
      this.db.$queryRaw<{ holds: number; holdUnits: number; investigations: number; rtvPending: number; disposalPending: number; pendingRelease: number }[]>`
        SELECT
          (SELECT count(*)::int FROM "warehouse_quality_holds" WHERE "status"::text = ANY(${[...OPEN_HOLD]}) ${hs}) AS holds,
          (SELECT COALESCE(sum("qty"), 0)::int FROM "warehouse_quality_holds" WHERE "status"::text = ANY(${[...OPEN_HOLD]}) ${hs}) AS "holdUnits",
          (SELECT count(*)::int FROM "warehouse_quality_holds" WHERE "status" = 'DISPOSITION_PENDING' AND "dispositionType" = 'RELEASE' ${hs}) AS "pendingRelease",
          (SELECT count(*)::int FROM "warehouse_investigations" WHERE "status" IN ('OPEN', 'SUBMITTED') ${hs}) AS investigations,
          (SELECT count(*)::int FROM "warehouse_vendor_returns" WHERE "status" IN ('DRAFT', 'APPROVED') ${hs}) AS "rtvPending",
          (SELECT count(*)::int FROM "warehouse_write_offs" WHERE "status"::text = ANY(${[...OPEN_WO]}) ${hs}) AS "disposalPending"`,
      this.db.$queryRaw<{ reasonCode: string; holds: number; units: number }[]>`
        SELECT "reasonCode", count(*)::int AS holds, COALESCE(sum("qty"), 0)::int AS units
        FROM "warehouse_quality_holds" WHERE "status"::text = ANY(${[...OPEN_HOLD]}) ${hs}
        GROUP BY "reasonCode" ORDER BY holds DESC`,
    ]);
    return { e, d, reasons };
  }

  /** D-78 N03: the caller's requests in the approvals inbox. */
  inboxRows(f: InboxFilter, take: number): Promise<InboxRow[]> {
    return this.db.$queryRaw<InboxRow[]>(inboxSql(Prisma.sql`SELECT 'WRITE_OFF'::text AS subject, w."id", w."woNo" AS "refNo",
        ('Write-off · ' || w."qty" || ' units') AS title, w."submittedBy" AS "requestedBy", w."submittedAt" AS "requestedAt",
        (CASE w."status"::text WHEN 'PENDING_QA' THEN 'PENDING' WHEN 'PENDING_FINANCE' THEN 'PENDING' WHEN 'APPROVED' THEN 'APPROVED'
          WHEN 'POSTED' THEN 'APPROVED' WHEN 'CANCELLED' THEN 'CANCELLED' ELSE 'REJECTED' END) AS status,
        COALESCE(w."rejectedAt", w."financeAt", w."cancelledAt") AS "decidedAt", w."warehouseId", ('quarantine/write-offs/' || w."id") AS "deepLink"
      FROM "warehouse_write_offs" w WHERE w."submittedBy" IS NOT NULL`, f, take));
  }
}
