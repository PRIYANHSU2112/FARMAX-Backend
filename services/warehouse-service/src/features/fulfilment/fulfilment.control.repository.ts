import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';
import { INVOICEABLE } from './fulfilment.rules.js';

const INVOICEABLE_SQL = Prisma.sql`('ALLOCATED','ASSIGNED','PICKING','PACKING','QC','READY_TO_DISPATCH')`;
const ACTIVE_SQL = Prisma.sql`('RELEASED','ALLOCATED','ASSIGNED','PICKING','PACKING','QC','READY_TO_DISPATCH')`;
const SHORTAGE_OPEN = (s: string) =>
  Prisma.sql`EXISTS (SELECT 1 FROM "warehouse_exceptions" e WHERE e."orderId" = ${Prisma.raw(s)}."orderId"
    AND e."shipmentId" = ${Prisma.raw(s)}."id" AND e."type" = 'SHORTAGE' AND e."status" IN ('OPEN','IN_REVIEW','PENDING_APPROVAL'))`;

const inScope = (col: string, scope: WarehouseScope, warehouseId?: string): Prisma.Sql => {
  if (warehouseId !== undefined) return Prisma.sql`AND ${Prisma.raw(col)} = ${warehouseId}::uuid`;
  return scope === 'ALL'
    ? Prisma.empty
    : Prisma.sql`AND ${Prisma.raw(col)} = ANY(${[...scope]}::uuid[])`;
};

const CANDIDATE = {
  id: true,
  shipmentNo: true,
  orderId: true,
  warehouseId: true,
  status: true,
  holdActive: true,
  invoiceDocNo: true,
  invoiceHash: true,
  invoiceError: true,
  draftInvoiceNo: true,
  invoiceVoidMonth: true,
  lines: {
    select: { orderLineNo: true, qty: true, cancelledQty: true, packedQty: true },
    orderBy: { lineNo: 'asc' },
  },
} satisfies Prisma.WmsShipmentSelect;
export type InvoiceCandidate = Prisma.WmsShipmentGetPayload<{ select: typeof CANDIDATE }>;

export interface NeedsActionRow {
  shipmentId: string;
  shipmentNo: string;
  orderId: string;
  orderNo: string;
  customerName: string | null;
  status: string;
  holdActive: boolean;
  invoiceError: string | null;
  complianceStatus: string;
  slaDueAt: Date | null;
  shortage: boolean;
}

export interface OpsRow {
  shipmentId: string;
  shipmentNo: string;
  orderId: string;
  orderNo: string;
  customerName: string | null;
  status: string;
  priority: string;
  value: string;
  units: number;
  slaDueAt: Date | null;
  atRisk: boolean;
}

/**
 * D-75 P1 reads and writes of fulfilment control (05) and invoice at confirmation. Shipments,
 * orders and exceptions are fulfilment's own tables; every list is index-driven
 * (warehouseId, status, slaDueAt) or uses the partial "invoiceDirtyAt" index.
 */
export class FulfilmentControlRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  // ── invoice at confirmation ──

  /** The invoice-order job's work list: dirty shipments of one order still in the warehouse. */
  invoiceCandidates(orderId: string, tx?: Tx): Promise<InvoiceCandidate[]> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsShipment.findMany({
        where: { orderId, invoiceDirtyAt: { not: null }, status: { in: [...INVOICEABLE] } },
        select: CANDIDATE,
        orderBy: { id: 'asc' },
      }),
    );
  }

  /** Shipments of the order with an open SHORTAGE (their invoice waits for the resolution). */
  async openShortages(orderId: string): Promise<Set<string>> {
    const rows = await withPrismaErrors(
      () =>
        this.db.$queryRaw<{ id: string }[]>`
        SELECT DISTINCT "shipmentId"::text AS id FROM "warehouse_exceptions"
        WHERE "orderId" = ${orderId}::uuid AND "shipmentId" IS NOT NULL
          AND "type" = 'SHORTAGE' AND "status" IN ('OPEN','IN_REVIEW','PENDING_APPROVAL')`,
    );
    return new Set(rows.map((r) => r.id));
  }

  /** Writes the invoice cache. No version bump: it mirrors order-service, not a staff change. */
  async setInvoice(tx: Tx, id: string, data: Prisma.WmsShipmentUncheckedUpdateInput) {
    await tx.wmsShipment.update({ where: { id }, data, select: { id: true } });
  }

  /** Sweep (b): orders with a shipment dirty since before `olderThan` (no error, no open SHORTAGE). */
  dirtyOrders(olderThan: Date, limit: number) {
    return withPrismaErrors(
      () =>
        this.db.$queryRaw<{ orderId: string; dirtyAt: Date }[]>`
        SELECT s."orderId"::text AS "orderId", min(s."invoiceDirtyAt") AS "dirtyAt"
        FROM "warehouse_shipments" s
        WHERE s."invoiceDirtyAt" IS NOT NULL AND s."invoiceDirtyAt" < ${olderThan}
          AND s."invoiceError" IS NULL AND s."status" IN ${INVOICEABLE_SQL}
          AND NOT ${SHORTAGE_OPEN('s')}
        GROUP BY s."orderId" ORDER BY min(s."invoiceDirtyAt") LIMIT ${limit}`,
    );
  }

  /**
   * D-84: invoiced shipments still in the warehouse: all of them (month end), or the ones whose
   * invoice belongs to an earlier month / is being voided.
   */
  undispatchedInvoices(f: { warehouseIds?: readonly string[]; before?: Date }, limit: number) {
    return withPrismaErrors(() =>
      this.db.wmsShipment.findMany({
        where: {
          invoiceDocNo: { not: null },
          status: { in: [...INVOICEABLE] },
          ...(f.warehouseIds === undefined ? {} : { warehouseId: { in: [...f.warehouseIds] } }),
          ...(f.before === undefined
            ? {}
            : { OR: [{ invoiceIssuedAt: { lt: f.before } }, { invoiceVoidMonth: { not: null } }] }),
        },
        select: {
          id: true,
          shipmentNo: true,
          orderId: true,
          warehouseId: true,
          invoiceDocNo: true,
          invoiceIssuedAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      }),
    );
  }

  /** D-84: READY shipments above the e-way limit without a valid e-way bill. */
  ewayMissing(thresholdPaise: number, limit: number) {
    return withPrismaErrors(
      () => this.db.$queryRaw<
        { id: string; shipmentNo: string; warehouseId: string; invoiceDocNo: string | null }[]
      >`
        SELECT s."id"::text AS id, s."shipmentNo", s."warehouseId"::text AS "warehouseId", s."invoiceDocNo"
        FROM "warehouse_shipments" s
        WHERE s."status" = 'READY_TO_DISPATCH' AND ROUND(s."value" * 100) > ${thresholdPaise}
          AND NOT EXISTS (SELECT 1 FROM "warehouse_shipment_documents" d WHERE d."shipmentId" = s."id"
            AND d."docType" = 'EWAY_BILL' AND d."status" = 'ACTIVE' AND d."validUntil" > now())
        LIMIT ${limit}`,
    );
  }

  /** INVOICE alerts: shipments whose invoice at confirmation failed. */
  invoiceErrors(limit: number) {
    return withPrismaErrors(() =>
      this.db.wmsShipment.findMany({
        where: {
          invoiceDirtyAt: { not: null },
          invoiceError: { not: null },
          status: { in: [...INVOICEABLE] },
        },
        select: { id: true, shipmentNo: true, warehouseId: true, invoiceError: true },
        take: limit,
      }),
    );
  }

  /**
   * Sweep (a): RELEASED since before `olderThan`, not held, compliance cleared, nothing allocated,
   * no pending reallocation, no open SHORTAGE: the post-release job was lost.
   */
  stuckReleased(olderThan: Date, limit: number) {
    return withPrismaErrors(
      () =>
        this.db.$queryRaw<{ id: string; warehouseId: string; version: number }[]>`
        SELECT s."id"::text AS id, s."warehouseId"::text AS "warehouseId", s."version"
        FROM "warehouse_shipments" s JOIN "warehouse_orders" o ON o."orderId" = s."orderId"
        WHERE s."status" = 'RELEASED' AND s."holdActive" = false AND s."releasedAt" < ${olderThan}
          AND o."complianceStatus" IN ('APPROVED','NOT_REQUIRED')
          AND NOT EXISTS (SELECT 1 FROM "warehouse_shipment_lines" l WHERE l."shipmentId" = s."id"
            AND (l."allocatedQty" > 0 OR l."reallocationId" IS NOT NULL))
          AND NOT ${SHORTAGE_OPEN('s')}
        ORDER BY s."releasedAt" LIMIT ${limit}`,
    );
  }

  // ── 05.01 control summary ──

  /** Orders received + auto-allocated over [from, to] (IST days, daily counters). */
  async dailyTotals(
    scope: WarehouseScope,
    warehouseId: string | undefined,
    from: string,
    to: string,
  ) {
    const [r] = await withPrismaErrors(
      () =>
        this.db.$queryRaw<{ received: number; autoAllocated: number }[]>`
        SELECT coalesce(sum("received"), 0)::int AS received,
               coalesce(sum("autoAllocated"), 0)::int AS "autoAllocated"
        FROM "warehouse_fulfilment_daily"
        WHERE "day" BETWEEN ${from}::date AND ${to}::date ${inScope('"warehouseId"', scope, warehouseId)}`,
    );
    return r ?? { received: 0, autoAllocated: 0 };
  }

  /** Live: ready to pick (ALLOCATED + ASSIGNED) and open shipments due before `dueBy`. */
  async liveCounts(scope: WarehouseScope, warehouseId: string | undefined, dueBy: Date) {
    const [r] = await withPrismaErrors(
      () =>
        this.db.$queryRaw<{ readyToPick: number; dueToday: number }[]>`
        SELECT count(*) FILTER (WHERE "status" IN ('ALLOCATED','ASSIGNED'))::int AS "readyToPick",
               count(*) FILTER (WHERE "slaDueAt" < ${dueBy})::int AS "dueToday"
        FROM "warehouse_shipments"
        WHERE "status" IN ${ACTIVE_SQL} ${inScope('"warehouseId"', scope, warehouseId)}`,
    );
    return r ?? { readyToPick: 0, dueToday: 0 };
  }

  /** "Orders needing action": released / allocated shipments without a picker, most urgent first. */
  needsAction(scope: WarehouseScope, warehouseId: string | undefined, limit: number) {
    return withPrismaErrors(
      () =>
        this.db.$queryRaw<NeedsActionRow[]>`
        SELECT s."id"::text AS "shipmentId", s."shipmentNo", s."orderId"::text AS "orderId",
               o."orderNo", o."customerName", s."status"::text AS status, s."holdActive",
               s."invoiceError", o."complianceStatus"::text AS "complianceStatus", s."slaDueAt",
               ${SHORTAGE_OPEN('s')} AS shortage
        FROM "warehouse_shipments" s JOIN "warehouse_orders" o ON o."orderId" = s."orderId"
        WHERE s."status" IN ('RELEASED','ALLOCATED') ${inScope('s."warehouseId"', scope, warehouseId)}
        ORDER BY s."slaDueAt" ASC NULLS LAST, s."id" LIMIT ${limit}`,
    );
  }

  /** The newest ALLOCATED shipment (auto pick plan waiting for a picker). */
  async latestAllocated(scope: WarehouseScope, warehouseId: string | undefined) {
    const [r] = await withPrismaErrors(
      () =>
        this.db.$queryRaw<{ id: string }[]>`
        SELECT "id"::text AS id FROM "warehouse_shipments"
        WHERE "status" = 'ALLOCATED' ${inScope('"warehouseId"', scope, warehouseId)}
        ORDER BY "allocatedAt" DESC NULLS LAST, "id" DESC LIMIT 1`,
    );
    return r?.id ?? null;
  }

  // ── 05.20 operations list ──

  /** Open shipments of a tab, keyset on (slaDueAt, id); `limit + 1` rows. */
  opsOrders(
    scope: WarehouseScope,
    warehouseId: string | undefined,
    tab: 'all' | 'priority' | 'high_value' | 'delayed',
    highValue: string,
    after: [string | null, string] | null,
    limit: number,
  ) {
    const now = new Date();
    const filter =
      tab === 'priority'
        ? Prisma.sql`AND s."priority" = 'PRIORITY'`
        : tab === 'high_value'
          ? Prisma.sql`AND s."value" >= ${highValue}::numeric`
          : tab === 'delayed'
            ? Prisma.sql`AND (s."atRisk" OR s."slaDueAt" < ${now})`
            : Prisma.empty;
    // NULL slaDueAt sorts last ('infinity'); the cursor carries the same sort key.
    const key = Prisma.sql`coalesce(s."slaDueAt", 'infinity'::timestamp)`;
    const keyset =
      after === null
        ? Prisma.empty
        : Prisma.sql`AND (${key}, s."id") > (coalesce(${after[0]}::timestamp, 'infinity'::timestamp), ${after[1]}::uuid)`;
    return withPrismaErrors(
      () =>
        this.db.$queryRaw<OpsRow[]>`
        SELECT s."id"::text AS "shipmentId", s."shipmentNo", s."orderId"::text AS "orderId",
               o."orderNo", o."customerName", s."status"::text AS status, s."priority"::text AS priority,
               s."value"::text AS value, s."unitCount" AS units, s."slaDueAt", s."atRisk"
        FROM "warehouse_shipments" s JOIN "warehouse_orders" o ON o."orderId" = s."orderId"
        WHERE s."status" IN ${ACTIVE_SQL} ${inScope('s."warehouseId"', scope, warehouseId)} ${filter} ${keyset}
        ORDER BY ${key}, s."id" LIMIT ${limit + 1}`,
    );
  }

  /** Tab counts of the operations list. */
  async opsCounts(scope: WarehouseScope, warehouseId: string | undefined, highValue: string) {
    const now = new Date();
    const [r] = await withPrismaErrors(
      () =>
        this.db.$queryRaw<{ all: number; priority: number; highValue: number; delayed: number }[]>`
        SELECT count(*)::int AS "all",
               count(*) FILTER (WHERE "priority" = 'PRIORITY')::int AS priority,
               count(*) FILTER (WHERE "value" >= ${highValue}::numeric)::int AS "highValue",
               count(*) FILTER (WHERE "atRisk" OR "slaDueAt" < ${now})::int AS delayed
        FROM "warehouse_shipments"
        WHERE "status" IN ${ACTIVE_SQL} ${inScope('"warehouseId"', scope, warehouseId)}`,
    );
    return r ?? { all: 0, priority: 0, highValue: 0, delayed: 0 };
  }
}
