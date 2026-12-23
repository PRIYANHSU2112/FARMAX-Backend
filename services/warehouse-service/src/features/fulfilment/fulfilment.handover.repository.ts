import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';

export type DocRow = Prisma.WmsShipmentDocumentGetPayload<object>;
export type AttemptRow = Prisma.WmsDeliveryAttemptGetPayload<object>;
export type LinkRow = Prisma.WmsTrackingLinkGetPayload<object>;

const inScope = (col: string, scope: WarehouseScope, warehouseId?: string): Prisma.Sql => {
  if (warehouseId !== undefined) return Prisma.sql`AND ${Prisma.raw(col)} = ${warehouseId}::uuid`;
  return scope === 'ALL'
    ? Prisma.empty
    : Prisma.sql`AND ${Prisma.raw(col)} = ANY(${[...scope]}::uuid[])`;
};
export interface RegisterFilter {
  warehouseId?: string;
  docType?: string;
  status?: string;
  q?: string;
  from?: Date;
  to?: Date;
}
export interface RegisterDocRow {
  id: string;
  docType: string;
  refNo: string;
  warehouseId: string;
  status: string;
  at: Date;
  shipmentId: string | null;
  valuePaise: bigint | null;
}

/** D-78 C43: the dispatch board filters. */
export interface BoardFilter {
  channel?: string;
  priority?: string;
  zone?: string;
}
const ofBoard = (f: BoardFilter): Prisma.Sql => Prisma.sql`
  ${f.priority === undefined ? Prisma.empty : Prisma.sql`AND s."priority"::text = ${f.priority}`}
  ${
    f.channel === undefined && f.zone === undefined
      ? Prisma.empty
      : Prisma.sql`AND EXISTS (SELECT 1 FROM "warehouse_orders" o WHERE o."orderId" = s."orderId"
        ${f.channel === undefined ? Prisma.empty : Prisma.sql`AND o."channel" = ${f.channel}`}
        ${f.zone === undefined ? Prisma.empty : Prisma.sql`AND lower(o."district") = lower(${f.zone})`})`
  }`;

/** Statuses the dispatch activity feed shows (notes written in them included). */
const DISPATCH_FEED = [
  'READY_TO_DISPATCH',
  'DISPATCHED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'DELIVERY_FAILED',
  'RETURNED_TO_WAREHOUSE',
];

const PKG = {
  id: true,
  shipmentId: true,
  boxNo: true,
  status: true,
  weightKg: true,
  lengthCm: true,
  widthCm: true,
  heightCm: true,
  tempMaxC: true,
  shipperTag: true,
  loggerSerial: true,
  sealNo: true,
  loadedTripId: true,
  loadedAt: true,
  loadedBy: true,
} as const satisfies Prisma.WmsPackageSelect;
export type LoadPackageRow = Prisma.WmsPackageGetPayload<{ select: typeof PKG }>;

/**
 * D-75 P4 (W11): shipment documents (e-way bill, LR copy), delivery attempts, tracking links and
 * package scan-out state. Only fulfilment tables; trips are dispatch's.
 */
export class FulfilmentHandoverRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  // ── documents ──

  documents(shipmentIds: readonly string[], tx?: Tx): Promise<DocRow[]> {
    if (shipmentIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsShipmentDocument.findMany({
        where: { shipmentId: { in: [...new Set(shipmentIds)] } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 500,
      }),
    );
  }

  async createDocument(tx: Tx, data: Prisma.WmsShipmentDocumentUncheckedCreateInput) {
    return tx.wmsShipmentDocument.create({ data });
  }

  /** The ACTIVE document of a type is replaced (one ACTIVE per type, partial unique key). */
  async cancelActive(
    tx: Tx,
    shipmentId: string,
    docType: DocRow['docType'],
    by: string | null,
    reason: string,
  ): Promise<number> {
    const r = await tx.wmsShipmentDocument.updateMany({
      where: { shipmentId, docType, status: 'ACTIVE' },
      data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: by, cancelReason: reason },
    });
    return r.count;
  }

  /** D-77 W20.03: e-way bill extended from the compliance register. */
  async setEwayValidity(tx: Tx, shipmentId: string, validUntil: Date): Promise<number> {
    const r = await tx.wmsShipmentDocument.updateMany({
      where: { shipmentId, docType: 'EWAY_BILL', status: 'ACTIVE' },
      data: { validUntil },
    });
    return r.count;
  }

  async cancelDocument(tx: Tx, id: string, by: string, reason: string): Promise<number> {
    const r = await tx.wmsShipmentDocument.updateMany({
      where: { id, status: 'ACTIVE' },
      data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: by, cancelReason: reason },
    });
    return r.count;
  }

  // ── attempts ──

  attempts(shipmentId: string, tx?: Tx): Promise<AttemptRow[]> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsDeliveryAttempt.findMany({
        where: { shipmentId },
        orderBy: { attemptNo: 'asc' },
        take: 100,
      }),
    );
  }

  /** D-75 W18.09: the decision on each shipment's latest FAILED attempt (null = none yet). */
  async failedDecisions(shipmentIds: readonly string[]): Promise<Map<string, string | null>> {
    if (shipmentIds.length === 0) return new Map();
    const rows = await this.db.$queryRaw<{ shipmentId: string; decision: string | null }[]>`
      SELECT DISTINCT ON ("shipmentId") "shipmentId", "decision"::text AS "decision"
      FROM "warehouse_delivery_attempts"
      WHERE "shipmentId" = ANY(${[...new Set(shipmentIds)]}::uuid[]) AND "outcome" = 'FAILED'
      ORDER BY "shipmentId", "attemptNo" DESC`;
    return new Map(rows.map((r) => [r.shipmentId, r.decision]));
  }

  /** Idempotent per (shipment, attempt): a replayed outcome keeps the first row. */
  async addAttempt(tx: Tx, data: Prisma.WmsDeliveryAttemptCreateManyInput): Promise<void> {
    await tx.wmsDeliveryAttempt.createMany({ data: [data], skipDuplicates: true });
  }

  /** The decision on the latest FAILED attempt without one (null = none open). */
  async decide(
    tx: Tx,
    shipmentId: string,
    data: Pick<
      Prisma.WmsDeliveryAttemptUncheckedUpdateInput,
      'decision' | 'slotStart' | 'slotEnd' | 'decidedBy' | 'decidedAt'
    >,
  ): Promise<AttemptRow | null> {
    const last = await tx.wmsDeliveryAttempt.findFirst({
      where: { shipmentId, outcome: 'FAILED' },
      orderBy: { attemptNo: 'desc' },
    });
    if (last === null) return null;
    return tx.wmsDeliveryAttempt.update({ where: { id: last.id }, data });
  }

  // ── tracking link ──

  link(shipmentId: string, tx?: Tx): Promise<LinkRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsTrackingLink.findUnique({ where: { shipmentId } }),
    );
  }

  linkByToken(token: string): Promise<LinkRow | null> {
    return withPrismaErrors(() => this.db.wmsTrackingLink.findUnique({ where: { token } }));
  }

  /** Create once (unique shipmentId): a second dispatch move keeps the first token. */
  async ensureLink(tx: Tx, data: LinkRow): Promise<void> {
    await tx.wmsTrackingLink.createMany({ data: [data], skipDuplicates: true });
  }

  /** Rotate: the old token dies in the same transaction. */
  async replaceLink(tx: Tx, data: LinkRow): Promise<void> {
    await tx.wmsTrackingLink.deleteMany({ where: { shipmentId: data.shipmentId } });
    await tx.wmsTrackingLink.create({ data });
  }

  async setLinkExpiry(tx: Tx, shipmentId: string, expiresAt: Date): Promise<void> {
    await tx.wmsTrackingLink.updateMany({ where: { shipmentId }, data: { expiresAt } });
  }

  /** "Notify" requests of a shipment since a time (≤ 3 an hour), from its timeline. */
  notifyCount(tx: Tx, shipmentId: string, since: Date): Promise<number> {
    return tx.wmsShipmentEvent.count({
      where: { shipmentId, action: 'NOTIFY_REQUESTED', at: { gte: since } },
    });
  }

  // ── package scan-out ──

  packagesOf(shipmentIds: readonly string[], tx?: Tx): Promise<LoadPackageRow[]> {
    if (shipmentIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsPackage.findMany({
        where: { shipmentId: { in: [...new Set(shipmentIds)] } },
        select: PKG,
        orderBy: [{ shipmentId: 'asc' }, { boxNo: 'asc' }],
        take: 5_000,
      }),
    );
  }

  async lockPackage(tx: Tx, shipmentId: string, boxNo: number): Promise<LoadPackageRow | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "warehouse_packages"
      WHERE "shipmentId" = ${shipmentId}::uuid AND "boxNo" = ${boxNo} FOR UPDATE`;
    const id = rows[0]?.id;
    return id === undefined ? null : tx.wmsPackage.findUnique({ where: { id }, select: PKG });
  }

  async setLoaded(
    tx: Tx,
    id: string,
    data: { loadedTripId: string | null; loadedAt: Date | null; loadedBy: string | null },
  ): Promise<void> {
    await tx.wmsPackage.update({ where: { id }, data, select: { id: true } });
  }

  /** A re-delivery leg or a cancelled trip: packages are scanned out again. */
  async resetLoads(tx: Tx, where: { shipmentId?: string; loadedTripId?: string }) {
    if (where.shipmentId === undefined && where.loadedTripId === undefined)
      throw new Error('resetLoads needs a shipment or a trip');
    const r = await tx.wmsPackage.updateMany({
      where: {
        ...(where.shipmentId === undefined ? {} : { shipmentId: where.shipmentId }),
        loadedTripId: where.loadedTripId ?? { not: null },
      },
      data: { loadedTripId: null, loadedAt: null, loadedBy: null },
    });
    return r.count;
  }

  // ── re-delivery hold alert ──

  /** Failed shipments whose last failure is older than `before` (goods held at the warehouse). */
  redeliveryHolds(before: Date, take: number) {
    return this.db.$queryRaw<
      {
        id: string;
        shipmentNo: string;
        warehouseId: string;
        failedAt: Date;
        decision: string | null;
        rescheduledFor: Date | null;
      }[]
    >`
      SELECT s."id", s."shipmentNo", s."warehouseId", a."at" AS "failedAt", a."decision"::text AS "decision",
        s."rescheduledFor"
      FROM "warehouse_shipments" s
      JOIN LATERAL (
        SELECT "at", "decision" FROM "warehouse_delivery_attempts"
        WHERE "shipmentId" = s."id" ORDER BY "attemptNo" DESC LIMIT 1
      ) a ON true
      WHERE s."status" = 'DELIVERY_FAILED' AND a."at" < ${before}
      ORDER BY a."at" LIMIT ${take}`;
  }

  // ── dispatch board (07 / W11.01) ──

  /** One scan of the open dispatch shipments: ready, re-delivery, on the road, documents. */
  async dispatchCounts(
    scope: WarehouseScope,
    warehouseId: string | undefined,
    ewayPaise: number,
    f: BoardFilter = {},
  ) {
    const [r] = await this.db.$queryRaw<
      {
        ready: number;
        redelivery: number;
        inTransit: number;
        failed: number;
        ewayRequired: number;
        ewayEntered: number;
        readyInvoiced: number;
        readyQcPassed: number;
      }[]
    >`
      SELECT
        count(*) FILTER (WHERE s."status" = 'READY_TO_DISPATCH' AND NOT s."holdActive")::int AS ready,
        count(*) FILTER (WHERE s."status" = 'DELIVERY_FAILED' AND s."rescheduledFor" IS NOT NULL)::int AS redelivery,
        count(*) FILTER (WHERE s."status" IN ('DISPATCHED','OUT_FOR_DELIVERY'))::int AS "inTransit",
        count(*) FILTER (WHERE s."status" = 'DELIVERY_FAILED')::int AS failed,
        count(*) FILTER (WHERE s."status" IN ('PACKING','QC','READY_TO_DISPATCH') AND s."value" * 100 > ${ewayPaise})::int AS "ewayRequired",
        count(*) FILTER (WHERE s."status" IN ('PACKING','QC','READY_TO_DISPATCH') AND s."value" * 100 > ${ewayPaise}
          AND EXISTS (SELECT 1 FROM "warehouse_shipment_documents" d
            WHERE d."shipmentId" = s."id" AND d."docType" = 'EWAY_BILL' AND d."status" = 'ACTIVE'))::int AS "ewayEntered",
        count(*) FILTER (WHERE s."status" = 'READY_TO_DISPATCH' AND NOT s."holdActive" AND s."invoiceDocNo" IS NOT NULL)::int AS "readyInvoiced",
        count(*) FILTER (WHERE s."status" = 'READY_TO_DISPATCH' AND NOT s."holdActive" AND s."qcPassedAt" IS NOT NULL)::int AS "readyQcPassed"
      FROM "warehouse_shipments" s
      WHERE s."status" IN ('PACKING','QC','READY_TO_DISPATCH','DISPATCHED','OUT_FOR_DELIVERY','DELIVERY_FAILED')
        ${inScope('s."warehouseId"', scope, warehouseId)} ${ofBoard(f)}`;
    return (
      r ?? {
        ready: 0,
        redelivery: 0,
        inTransit: 0,
        failed: 0,
        ewayRequired: 0,
        ewayEntered: 0,
        readyInvoiced: 0,
        readyQcPassed: 0,
      }
    );
  }

  /** Latest dispatch-stage shipment events (index on "at" DESC; bounded by since). */
  activity(scope: WarehouseScope, warehouseId: string | undefined, since: Date, limit: number) {
    return this.db.$queryRaw<
      {
        id: string;
        shipmentId: string;
        shipmentNo: string;
        warehouseId: string;
        action: string;
        fromStatus: string | null;
        toStatus: string;
        actorType: string;
        note: string | null;
        at: Date;
      }[]
    >`
      SELECT e."id", e."shipmentId", s."shipmentNo", s."warehouseId", e."action", e."fromStatus",
        e."toStatus", e."actorType", e."note", e."at"
      FROM "warehouse_shipment_events" e
      JOIN "warehouse_shipments" s ON s."id" = e."shipmentId"
      WHERE e."at" >= ${since} AND e."toStatus" = ANY(${DISPATCH_FEED})
        ${inScope('s."warehouseId"', scope, warehouseId)}
      ORDER BY e."at" DESC LIMIT ${limit}`;
  }

  /** D-78 C43: dispatched / delivered today and yesterday (IST), and the POD mix of 7 days. */
  async dayMoves(
    scope: WarehouseScope,
    warehouseId: string | undefined,
    f: BoardFilter,
    today: Date,
  ) {
    const yesterday = new Date(today.getTime() - 86_400_000);
    const week = new Date(today.getTime() - 6 * 86_400_000);
    const where = Prisma.sql`${inScope('s."warehouseId"', scope, warehouseId)} ${ofBoard(f)}`;
    const [[d], [v], [p]] = await Promise.all([
      this.db.$queryRaw<{ today: number; yesterday: number }[]>`
        SELECT count(*) FILTER (WHERE s."dispatchedAt" >= ${today})::int AS today,
          count(*) FILTER (WHERE s."dispatchedAt" < ${today})::int AS yesterday
        FROM "warehouse_shipments" s WHERE s."dispatchedAt" >= ${yesterday} ${where}`,
      this.db.$queryRaw<{ today: number; yesterday: number }[]>`
        SELECT count(*) FILTER (WHERE s."deliveredAt" >= ${today})::int AS today,
          count(*) FILTER (WHERE s."deliveredAt" < ${today})::int AS yesterday
        FROM "warehouse_shipments" s WHERE s."deliveredAt" >= ${yesterday} ${where}`,
      this.db.$queryRaw<{ otp: number; override: number; none: number }[]>`
        SELECT count(*) FILTER (WHERE p."byOtp")::int AS otp, count(*) FILTER (WHERE NOT p."byOtp")::int AS override,
          count(*) FILTER (WHERE p."shipmentId" IS NULL)::int AS none
        FROM "warehouse_shipments" s LEFT JOIN "warehouse_pods" p ON p."shipmentId" = s."id"
        WHERE s."deliveredAt" >= ${week} ${where}`,
    ]);
    return {
      dispatched: d ?? { today: 0, yesterday: 0 },
      delivered: v ?? { today: 0, yesterday: 0 },
      pod: p ?? { otp: 0, override: 0, none: 0 },
    };
  }

  /** D-78 C45: delivered flag and box count per shipment (trip progress). */
  tripCargo(ids: readonly string[]) {
    if (ids.length === 0)
      return Promise.resolve([] as { id: string; delivered: boolean; packages: number }[]);
    return this.db.$queryRaw<{ id: string; delivered: boolean; packages: number }[]>`
      SELECT s."id"::text AS id, s."deliveredAt" IS NOT NULL AS delivered,
        (SELECT count(*)::int FROM "warehouse_packages" p WHERE p."shipmentId" = s."id") AS packages
      FROM "warehouse_shipments" s WHERE s."id" = ANY(${[...ids]}::uuid[])`;
  }

  /** D-78 N21: invoices and LR copies, newest first (keyset on at, id). */
  registerDocs(
    scope: WarehouseScope,
    f: RegisterFilter,
    limit: number,
    after: { at: Date; id: string } | null,
  ) {
    return this.db.$queryRaw<RegisterDocRow[]>`
      SELECT x.* FROM (
        SELECT s."id"::text AS id, 'INVOICE' AS "docType", s."invoiceDocNo" AS "refNo", s."warehouseId"::text AS "warehouseId",
          'ACTIVE' AS status, s."invoiceIssuedAt" AS at, s."id"::text AS "shipmentId", round(s."value" * 100)::bigint AS "valuePaise"
        FROM "warehouse_shipments" s WHERE s."invoiceDocNo" IS NOT NULL AND s."invoiceIssuedAt" IS NOT NULL
        UNION ALL
        SELECT d."id"::text, d."docType"::text, d."refNo", d."warehouseId"::text, d."status"::text, d."createdAt",
          d."shipmentId"::text, NULL::bigint
        FROM "warehouse_shipment_documents" d WHERE d."docType" = 'LR_COPY'
      ) x
      WHERE true ${inScope('x."warehouseId"::uuid', scope, f.warehouseId)}
        ${f.docType === undefined ? Prisma.empty : Prisma.sql`AND x."docType" = ${f.docType}`}
        ${f.status === undefined ? Prisma.empty : Prisma.sql`AND x.status = ${f.status}`}
        ${f.q === undefined ? Prisma.empty : Prisma.sql`AND x."refNo" ILIKE ${'%' + f.q + '%'}`}
        ${f.from === undefined ? Prisma.empty : Prisma.sql`AND x.at >= ${f.from}`}
        ${f.to === undefined ? Prisma.empty : Prisma.sql`AND x.at < ${f.to}`}
        ${after === null ? Prisma.empty : Prisma.sql`AND (x.at, x.id) < ((${after.at.toISOString()}::timestamptz AT TIME ZONE 'UTC'), ${after.id})`}
      ORDER BY x.at DESC, x.id DESC LIMIT ${limit + 1}`;
  }
}
