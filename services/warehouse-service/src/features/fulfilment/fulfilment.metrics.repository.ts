import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { istStart } from './fulfilment.rules.js';

type Tx = Prisma.TransactionClient;

/** One group of completed orders (a day, a node or the whole range). */
export interface OrderFactsGroup {
  day: string | null;
  nodeId: string | null;
  orders: number;
  /** Orders with a promise date (the K6 / OTIF / perfect-order denominator). */
  promised: number;
  onTime: number;
  otif: number;
  inFull: number;
  firstFill: number;
  perfect: number;
  split: number;
  cycleP50Min: number | null;
  cycleP90Min: number | null;
}

export interface NodeCount {
  warehouseId: string;
  total: number;
  hits: number;
}

export interface IssuedBatchMonth {
  batchId: string;
  /** YYYY-MM-01 (IST month). */
  month: string;
  units: number;
  /** Decimal as text (exact paise). */
  gmv: string;
  firstAt: Date;
}

export interface CostedShipment {
  shipmentId: string;
  warehouseId: string;
  orderId: string;
  weightKg: number;
  packType: string | null;
}

/**
 * D-76 per-order facts of one completion window: orders whose LAST delivery falls in [gte, lt) and
 * that have no open shipment and no OPEN backorder. One definition for the nightly rows and the
 * live "today" read. Timestamps are UTC `timestamp` columns; days are IST.
 */
const facts = (gte: Date, lt: Date, ewayPaise: number) => Prisma.sql`
  WITH cand AS (
    SELECT DISTINCT s."orderId" FROM "warehouse_shipments" s
    WHERE s."deliveredAt" >= ${gte} AND s."deliveredAt" < ${lt}
  ),
  sh AS (
    SELECT s."orderId",
      count(*) FILTER (WHERE s."status" <> 'CANCELLED')::int AS shipments,
      bool_or(s."status" NOT IN ('DELIVERED','FULFILLED','CANCELLED','RETURNED_TO_WAREHOUSE')) AS open,
      max(s."deliveredAt") AS "lastAt",
      max(s."dispatchedAt") AS "lastOut",
      bool_and(s."deliveredAt" IS NULL OR (
        EXISTS (SELECT 1 FROM "warehouse_pods" p WHERE p."shipmentId" = s."id")
        AND (s."value" * 100 <= ${ewayPaise} OR EXISTS (SELECT 1 FROM "warehouse_shipment_documents" d
          WHERE d."shipmentId" = s."id" AND d."docType" = 'EWAY_BILL' AND d."status" = 'ACTIVE')))) AS docs
    FROM "warehouse_shipments" s JOIN cand USING ("orderId")
    GROUP BY s."orderId"
  ),
  node AS (
    SELECT DISTINCT ON (x."orderId") x."orderId", x."warehouseId"
    FROM (
      SELECT s."orderId", s."warehouseId", sum(s."lineCount") AS lc, sum(s."unitCount") AS uc
      FROM "warehouse_shipments" s JOIN cand USING ("orderId")
      WHERE s."status" <> 'CANCELLED'
      GROUP BY 1, 2
    ) x
    ORDER BY x."orderId", x.lc DESC, x.uc DESC, x."warehouseId"
  ),
  need AS (
    SELECT l."orderId", l."variantId", sum(l."qty" - l."cancelledQty") AS q
    FROM "warehouse_order_lines" l JOIN cand USING ("orderId")
    GROUP BY 1, 2
  ),
  got AS (
    SELECT s."orderId", sl."variantId", sum(sl."deliveredQty") AS q
    FROM "warehouse_shipment_lines" sl
    JOIN "warehouse_shipments" s ON s."id" = sl."shipmentId"
    JOIN cand USING ("orderId")
    GROUP BY 1, 2
  ),
  filled AS (
    SELECT n."orderId", bool_and(COALESCE(g.q, 0) >= n.q) AS "inFull"
    FROM need n LEFT JOIN got g USING ("orderId", "variantId")
    GROUP BY n."orderId"
  )
  SELECT c."orderId",
    ((sh."lastAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date AS day,
    node."warehouseId" AS "nodeId",
    sh.shipments,
    CASE WHEN o."promisedBy" IS NULL THEN NULL ELSE sh."lastAt" <= o."promisedBy" END AS "onTime",
    COALESCE(f."inFull", true) AS "inFull",
    NOT (
      EXISTS (SELECT 1 FROM "warehouse_backorders" b WHERE b."orderId" = c."orderId")
      OR EXISTS (SELECT 1 FROM "warehouse_reallocations" r WHERE r."orderId" = c."orderId")
      OR EXISTS (SELECT 1 FROM "warehouse_short_picks" sp WHERE sp."orderId" = c."orderId")
      OR EXISTS (SELECT 1 FROM "warehouse_exceptions" e WHERE e."orderId" = c."orderId"
        AND e."type" IN ('SHORTAGE','PARTIAL','ALLOCATION_ISSUE'))
    ) AS "firstFill",
    EXISTS (SELECT 1 FROM "warehouse_exceptions" e WHERE e."orderId" = c."orderId"
      AND (e."cause" = 'DAMAGED' OR e."type" = 'QUALITY')) AS damaged,
    sh.docs AS "docsComplete",
    CASE WHEN o."paidAt" IS NULL OR sh."lastOut" IS NULL THEN NULL
      ELSE GREATEST(0, round(EXTRACT(EPOCH FROM (sh."lastOut" - o."paidAt")) / 60))::int END AS "cycleMin",
    (SELECT count(*) FROM "warehouse_delivery_attempts" a
      JOIN "warehouse_shipments" s2 ON s2."id" = a."shipmentId"
      WHERE s2."orderId" = c."orderId" AND a."outcome" = 'FAILED')::int AS "failedAttempts"
  FROM cand c
  JOIN sh USING ("orderId")
  JOIN node USING ("orderId")
  LEFT JOIN "warehouse_orders" o ON o."orderId" = c."orderId"
  LEFT JOIN filled f ON f."orderId" = c."orderId"
  WHERE NOT sh.open AND sh."lastAt" >= ${gte} AND sh."lastAt" < ${lt}
    AND NOT EXISTS (SELECT 1 FROM "warehouse_backorders" b
      WHERE b."orderId" = c."orderId" AND b."status" = 'OPEN')`;

const COLS = Prisma.sql`"day", "nodeId", "shipments", "onTime", "inFull", "firstFill", "damaged", "docsComplete", "cycleMin"`;

/** D-76 fulfilment metrics (farmX-matrix #36–#43, #45): rollup + live reads of fulfilment tables. */
export class FulfilmentMetricsRepository {
  private readonly db: Cradle['db'];
  private readonly ewayPaise: number;

  constructor({ db, config }: Pick<Cradle, 'db' | 'config'>) {
    this.db = db;
    this.ewayPaise = config.EWAY_BILL_THRESHOLD_PAISE;
  }

  /**
   * Nightly: rebuild the rows of orders completed on the IST days [fromDay, beforeDay). Serialised by
   * an advisory lock, so overlapping runs (retry, two replicas) end with the same rows. An order that
   * completes again later (a follow-up shipment) moves to its new day (upsert on orderId).
   */
  async rebuild(tx: Tx, fromDay: string, beforeDay: string): Promise<number> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('warehouse-order-daily'))`;
    await tx.$executeRaw`DELETE FROM "warehouse_order_daily"
      WHERE "day" >= ${fromDay}::date AND "day" < ${beforeDay}::date`;
    return tx.$executeRaw`
      INSERT INTO "warehouse_order_daily" ("orderId", ${COLS}, "failedAttempts")
      SELECT "orderId", ${COLS}, "failedAttempts"
      FROM (${facts(istStart(fromDay), istStart(beforeDay), this.ewayPaise)}) f
      ON CONFLICT ("orderId") DO UPDATE SET "day" = EXCLUDED."day", "nodeId" = EXCLUDED."nodeId",
        "shipments" = EXCLUDED."shipments", "onTime" = EXCLUDED."onTime", "inFull" = EXCLUDED."inFull",
        "firstFill" = EXCLUDED."firstFill", "damaged" = EXCLUDED."damaged",
        "docsComplete" = EXCLUDED."docsComplete", "cycleMin" = EXCLUDED."cycleMin",
        "failedAttempts" = EXCLUDED."failedAttempts"`;
  }

  /** Grouped by day, by node and in total over the IST days [fromDay, toDay]; today read live. */
  async groups(
    fromDay: string,
    toDay: string,
    today: string,
    todayStart: Date,
    now: Date,
  ): Promise<OrderFactsGroup[]> {
    const live =
      toDay >= today
        ? Prisma.sql`UNION ALL SELECT ${COLS} FROM (${facts(todayStart, now, this.ewayPaise)}) t`
        : Prisma.empty;
    return this.db.$queryRaw<OrderFactsGroup[]>`
      WITH r AS (
        SELECT ${COLS} FROM "warehouse_order_daily"
        WHERE "day" >= ${fromDay}::date AND "day" <= ${toDay}::date AND "day" < ${today}::date
        ${live}
      )
      SELECT
        CASE WHEN GROUPING("day") = 0 THEN to_char("day", 'YYYY-MM-DD') END AS day,
        CASE WHEN GROUPING("nodeId") = 0 THEN "nodeId"::text END AS "nodeId",
        count(*)::int AS orders,
        count("onTime")::int AS promised,
        count(*) FILTER (WHERE "onTime")::int AS "onTime",
        count(*) FILTER (WHERE "onTime" AND "inFull")::int AS otif,
        count(*) FILTER (WHERE "inFull")::int AS "inFull",
        count(*) FILTER (WHERE "firstFill")::int AS "firstFill",
        count(*) FILTER (WHERE "onTime" AND "inFull" AND NOT "damaged" AND "docsComplete")::int AS perfect,
        count(*) FILTER (WHERE "shipments" > 1)::int AS split,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY "cycleMin") AS "cycleP50Min",
        percentile_cont(0.9) WITHIN GROUP (ORDER BY "cycleMin") AS "cycleP90Min"
      FROM r
      GROUP BY GROUPING SETS (("day"), ("nodeId"), ())`;
  }

  /** #43: delivered consignments per node, and those with an OTP-verified POD and a photo. */
  podCoverage(gte: Date, lt: Date): Promise<NodeCount[]> {
    return this.db.$queryRaw<NodeCount[]>`
      SELECT s."warehouseId", count(*)::int AS total,
        count(*) FILTER (WHERE p."byOtp" AND cardinality(p."mediaKeys") > 0)::int AS hits
      FROM "warehouse_shipments" s
      LEFT JOIN "warehouse_pods" p ON p."shipmentId" = s."id"
      WHERE s."deliveredAt" >= ${gte} AND s."deliveredAt" < ${lt}
      GROUP BY s."warehouseId"`;
  }

  /** #42: paid orders received, and those cancelled before any picking started. */
  async cancellations(gte: Date, lt: Date): Promise<{ total: number; hits: number }> {
    const [r] = await this.db.$queryRaw<{ total: number; hits: number }[]>`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE o."cancelledAt" IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM "warehouse_shipments" s
          WHERE s."orderId" = o."orderId" AND s."pickStartedAt" IS NOT NULL))::int AS hits
      FROM "warehouse_orders" o
      WHERE o."placedAt" >= ${gte} AND o."placedAt" < ${lt} AND o."paidAt" IS NOT NULL`;
    return r ?? { total: 0, hits: 0 };
  }

  /** #42: delivery attempts per node, and the failed ones. */
  attempts(gte: Date, lt: Date): Promise<NodeCount[]> {
    return this.db.$queryRaw<NodeCount[]>`
      SELECT s."warehouseId", count(*)::int AS total,
        count(*) FILTER (WHERE a."outcome" = 'FAILED')::int AS hits
      FROM "warehouse_delivery_attempts" a
      JOIN "warehouse_shipments" s ON s."id" = a."shipmentId"
      WHERE a."at" >= ${gte} AND a."at" < ${lt}
      GROUP BY s."warehouseId"`;
  }

  /** #45: open WEATHER holds per node (orders with an unfinished shipment there). */
  weatherHolds(): Promise<{ warehouseId: string; holds: number }[]> {
    return this.db.$queryRaw<{ warehouseId: string; holds: number }[]>`
      SELECT s."warehouseId", count(DISTINCT h."id")::int AS holds
      FROM "warehouse_holds" h
      JOIN "warehouse_shipments" s ON s."orderId" = h."orderId"
        AND s."status" NOT IN ('DELIVERED','FULFILLED','CANCELLED','RETURNED_TO_WAREHOUSE')
      WHERE h."reasonCode" = 'WEATHER' AND h."releasedAt" IS NULL
      GROUP BY s."warehouseId"`;
  }

  /** #59 K3: delivered consignments with a COA-needing batch (total) and those all VALID (hits). */
  coa(gte: Date, lt: Date): Promise<NodeCount[]> {
    return this.db.$queryRaw<NodeCount[]>`
      SELECT s."warehouseId", count(*)::int AS total, count(*) FILTER (WHERE s."coaComplete")::int AS hits
      FROM "warehouse_shipments" s
      WHERE s."deliveredAt" >= ${gte} AND s."deliveredAt" < ${lt} AND s."coaComplete" IS NOT NULL
      GROUP BY s."warehouseId"`;
  }

  /**
   * Vendor facts input: issued units and their GMV (qty × order-line price) per batch and IST
   * month of dispatch, from `fromMonth` (first day, IST) on. Returned-to-warehouse shipments excluded.
   */
  issuedByBatch(fromMonth: string): Promise<IssuedBatchMonth[]> {
    return this.db.$queryRaw<IssuedBatchMonth[]>`
      SELECT a."batchId",
        to_char(date_trunc('month', (s."dispatchedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD') AS "month",
        SUM(a."qty")::int AS "units", SUM(a."qty" * l."unitPrice")::text AS "gmv", min(s."dispatchedAt") AS "firstAt"
      FROM "warehouse_lot_allocations" a
      JOIN "warehouse_shipments" s ON s."id" = a."shipmentId"
      JOIN "warehouse_shipment_lines" l ON l."shipmentId" = a."shipmentId" AND l."lineNo" = a."lineNo"
      WHERE a."status" = 'ISSUED' AND s."dispatchedAt" >= ${istStart(fromMonth)}
        AND s."status" NOT IN ('RETURNED_TO_WAREHOUSE','CANCELLED')
      GROUP BY 1, 2`;
  }

  /** #44: shipment facts for trip-cost allocation (node, order, weight, main package type). */
  costedShipments(ids: readonly string[]): Promise<CostedShipment[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw<CostedShipment[]>`
      SELECT s."id" AS "shipmentId", s."warehouseId", s."orderId", s."weightKg"::float8 AS "weightKg",
        (SELECT p."packageType"::text FROM "warehouse_packages" p WHERE p."shipmentId" = s."id"
          GROUP BY p."packageType" ORDER BY count(*) DESC, p."packageType" LIMIT 1) AS "packType"
      FROM "warehouse_shipments" s
      WHERE s."id" = ANY(${[...ids]}::uuid[])`;
  }
}
