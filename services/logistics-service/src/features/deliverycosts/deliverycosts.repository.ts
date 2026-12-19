import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { OrderFee } from '../../adapters/order-client.js';
import type { Measured, TripCostRow } from './deliverycosts.rules.js';

export interface FactInput {
  tripCostId: string;
  shipmentId: string;
  orderId: string;
  day: string;
  warehouseId: string;
  pinCode: string;
}

export type GroupBy = 'month' | 'warehouse' | 'vehicle' | 'pin' | 'tier';

export interface MarginRow {
  total: boolean;
  key: string | null;
  label: string | null;
  orders: number;
  deliveries: number;
  trips: number;
  fullFeePaise: number;
  collectedPaise: number;
  tripCostPaise: number;
  splitCostPaise: number;
  tripsWithoutCost: number;
}

export interface SuggestionRow {
  id: string;
  month: Date;
  warehouseId: string;
  vehicleTypeId: string;
  trips: number;
  stops: number;
  routeKm: number;
  drops: number;
  routeShareBp: number;
  costPerDropPaise: number;
  avgFeePaise: number;
  currentRouteShareBp: number;
  currentBasePaise: number;
  suggestedBasePaise: number;
  suggestedMinDrops: number | null;
  status: string;
  decidedBy: string | null;
  decidedAt: Date | null;
  decisionReason: string | null;
  createdAt: Date;
  warehouseName?: string | null;
  vehicleName?: string | null;
}

/** Groups returned per report (PIN codes can be thousands); the worst margins come first. */
const MAX_GROUPS = 500;

/** Byte order: sorting 90,000 short keys in the language order takes twice as long. */
const BYTES = Prisma.sql`COLLATE "C"`;
const NO_LABEL = Prisma.sql`NULL::text`;
const KEYS: Record<GroupBy, { key: Prisma.Sql; label: Prisma.Sql }> = {
  month: { key: Prisma.sql`to_char(f."day", 'YYYY-MM')`, label: NO_LABEL },
  warehouse: { key: Prisma.sql`f."warehouseId"::text`, label: Prisma.sql`w."name"` },
  vehicle: {
    key: Prisma.sql`CASE WHEN c."kind" = 'COURIER' THEN 'COURIER' ELSE coalesce(c."vehicleTypeCode", 'UNKNOWN') END`,
    label: NO_LABEL,
  },
  pin: { key: Prisma.sql`f."pinCode"::text`, label: NO_LABEL },
  tier: { key: Prisma.sql`coalesce(f."tierCode", 'NONE')`, label: NO_LABEL },
};

/**
 * Trips of some India days with their cost in paise (`paise`, null = unknown). Day parts are shared
 * by the trips the vehicle made that day. A settled driver statement (`paidPaise`) replaces the
 * driver's part, and for a partner's own vehicle the whole estimate.
 */
const costCte = (from: string, to: string) => Prisma.sql`
  trip AS (
    SELECT t.*, count(*) OVER (PARTITION BY coalesce(t."vehicleId", t."id"), t."day") AS n
    FROM "logistics_trip_costs" t
    WHERE t."day" BETWEEN ${from}::date AND ${to}::date),
  cost AS (
    SELECT trip.*, (CASE
      WHEN "kind" = 'COURIER' THEN "expensePaise"
      WHEN "ownVehicle" AND "paidPaise" IS NOT NULL THEN "paidPaise" + coalesce("expensePaise", 0)
      ELSE "kmPaise" + coalesce("paidPaise", "driverDayPaise"::float8 / n)
        + "helperDayPaise"::float8 / n + coalesce("expensePaise", "tollsDayPaise"::float8 / n)
      END)::float8 AS paise
    FROM trip)`;

/** Only place that touches the trip-cost, delivery-fact and rate-suggestion tables (D-80 P8). */
export class DeliveryCostsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  // ── Costing job ──

  async newest(kind: TripCostRow['kind']): Promise<Date | null> {
    const r = await this.db.lgxTripCost.findFirst({
      where: { kind },
      orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
      select: { completedAt: true },
    });
    return r?.completedAt ?? null;
  }

  /** Road km of (warehouse, PIN) pairs, keyed `warehouse|pin`. */
  async laneKm(pairs: readonly { w: string; p: string }[]): Promise<Map<string, number>> {
    const rows = await this.db.$queryRaw<{ k: string; km: number }[]>`
      SELECT l."warehouseId"::text || '|' || l."pinCode" AS k, l."roadKm"::float8 AS km
      FROM jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) AS x(w uuid, p char(6))
      JOIN "logistics_delivery_lanes" l ON l."warehouseId" = x.w AND l."pinCode" = x.p`;
    return new Map(rows.map((r) => [r.k, r.km]));
  }

  /**
   * Stores one page. Re-reading a trip updates its cost; the order's fee stays on its first delivery
   * (the lock makes two runs take turns, the partial unique index is the guard).
   */
  async save(
    tx: Tx,
    trips: readonly TripCostRow[],
    facts: readonly FactInput[],
    fees: readonly OrderFee[],
  ): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('logistics:delivery-costing'))`;
    await tx.$executeRaw`
      INSERT INTO "logistics_trip_costs"
        ("id", "kind", "no", "warehouseId", "vehicleId", "vehicleTypeCode", "completedAt", "day", "km",
         "kmSource", "stops", "buyerKm", "kmPaise", "driverDayPaise", "helperDayPaise",
         "tollsDayPaise", "expensePaise", "ownVehicle")
      SELECT x."id", x."kind", x."no", x."warehouseId", x."vehicleId", x."vehicleTypeCode",
             x."completedAt" AT TIME ZONE 'UTC', x."day", x."km", x."kmSource", x."stops", x."buyerKm",
             x."kmPaise", x."driverDayPaise", x."helperDayPaise", x."tollsDayPaise", x."expensePaise",
             x."ownVehicle"
      FROM jsonb_to_recordset(${JSON.stringify(trips)}::jsonb) AS x(
        "id" uuid, "kind" text, "no" text, "warehouseId" uuid, "vehicleId" uuid,
        "vehicleTypeCode" text, "completedAt" timestamptz, "day" date, "km" numeric, "kmSource" text,
        "stops" int, "buyerKm" numeric, "kmPaise" int, "driverDayPaise" int, "helperDayPaise" int,
        "tollsDayPaise" int, "expensePaise" int, "ownVehicle" boolean)
      ON CONFLICT ("id") DO UPDATE SET
        "vehicleTypeCode" = EXCLUDED."vehicleTypeCode", "km" = EXCLUDED."km",
        "kmSource" = EXCLUDED."kmSource", "stops" = EXCLUDED."stops", "buyerKm" = EXCLUDED."buyerKm",
        "kmPaise" = EXCLUDED."kmPaise", "driverDayPaise" = EXCLUDED."driverDayPaise",
        "helperDayPaise" = EXCLUDED."helperDayPaise", "tollsDayPaise" = EXCLUDED."tollsDayPaise",
        "expensePaise" = EXCLUDED."expensePaise", "ownVehicle" = EXCLUDED."ownVehicle"`;
    await tx.$executeRaw`
      INSERT INTO "logistics_delivery_facts"
        ("tripCostId", "shipmentId", "orderId", "day", "warehouseId", "pinCode", "carriesFee")
      SELECT x."tripCostId", x."shipmentId", x."orderId", x."day", x."warehouseId", x."pinCode",
             row_number() OVER (PARTITION BY x."orderId" ORDER BY x."seq") = 1
               AND NOT EXISTS (SELECT 1 FROM "logistics_delivery_facts" f
                               WHERE f."orderId" = x."orderId" AND f."carriesFee")
      FROM jsonb_to_recordset(${JSON.stringify(facts.map((f, seq) => ({ ...f, seq })))}::jsonb) AS x(
        "tripCostId" uuid, "shipmentId" uuid, "orderId" uuid, "day" date, "warehouseId" uuid,
        "pinCode" text, "seq" int)
      ON CONFLICT ("tripCostId", "shipmentId") DO NOTHING`;
    await tx.$executeRaw`
      UPDATE "logistics_delivery_facts" f SET
        "tierCode" = x."tierCode",
        "fullFeePaise" = CASE WHEN f."carriesFee" THEN x."fullFeePaise" ELSE 0 END,
        "collectedPaise" = CASE WHEN f."carriesFee" THEN x."collectedPaise" ELSE 0 END
      FROM jsonb_to_recordset(${JSON.stringify(fees)}::jsonb)
        AS x("orderId" uuid, "tierCode" text, "fullFeePaise" int, "collectedPaise" int)
      WHERE f."orderId" = x."orderId"`;
  }

  /** What the driver statements since `from` pay per trip (asset-loss deductions left out). */
  fillPaid(from: string): Promise<number> {
    return this.db.$executeRaw`
      UPDATE "logistics_trip_costs" t SET "paidPaise" = p.paise
      FROM (
        SELECT (l->>'tripId')::uuid AS id, sum((l->>'amountPaise')::int)::int AS paise
        FROM "logistics_earning_statements" s CROSS JOIN LATERAL jsonb_array_elements(s."lines") l
        WHERE s."date" >= ${from}::date AND s."status" NOT IN ('DRAFT', 'REJECTED')
          AND l->>'type' <> 'ASSET_LOSS'
        GROUP BY 1) p
      WHERE p.id = t."id" AND t."paidPaise" IS DISTINCT FROM p.paise`;
  }

  // ── Report ──

  async margin(
    from: string,
    to: string,
    groupBy: GroupBy,
  ): Promise<{ rows: MarginRow[]; costedUntil: Date | null }> {
    const g = KEYS[groupBy];
    const order =
      groupBy === 'month'
        ? Prisma.sql`key`
        : Prisma.sql`coalesce(sum(collected), 0) - coalesce(sum(share * n), 0), key`;
    const [rows, costedUntil] = await Promise.all([
      this.db.$queryRaw<MarginRow[]>`
        WITH ${costCte(from, to)},
        part AS (
          SELECT c."id" AS trip, (${g.key}) ${BYTES} AS key, max(${g.label}) AS label,
                 max(c.paise) AS paise, count(*) AS n,
                 count(*) FILTER (WHERE f."carriesFee") AS orders,
                 sum(f."fullFeePaise") AS full_fee, sum(f."collectedPaise") AS collected
          FROM cost c
          JOIN "logistics_delivery_facts" f ON f."tripCostId" = c."id"
          LEFT JOIN "logistics_warehouses" w ON w."warehouseId" = f."warehouseId"
          GROUP BY 1, 2),
        x AS ( -- share = the trip's cost per delivery; first = count the trip once in the total
          SELECT part.*, paise / sum(n) OVER t AS share, row_number() OVER t = 1 AS first
          FROM part WINDOW t AS (PARTITION BY trip))
        SELECT grouping(key) = 1 AS total, key,
               CASE WHEN grouping(key) = 1 THEN NULL ELSE max(label) END AS label,
               coalesce(sum(orders), 0)::int AS orders, coalesce(sum(n), 0)::int AS deliveries,
               (CASE WHEN grouping(key) = 1 THEN count(*) FILTER (WHERE first) ELSE count(*) END)::int AS trips,
               coalesce(sum(full_fee), 0)::float8 AS "fullFeePaise",
               coalesce(sum(collected), 0)::float8 AS "collectedPaise",
               round(coalesce(sum(share * n), 0)) AS "tripCostPaise",
               round(coalesce(sum(share * (n - orders)), 0)) AS "splitCostPaise",
               (CASE WHEN grouping(key) = 1 THEN count(*) FILTER (WHERE first AND paise IS NULL)
                     ELSE count(*) FILTER (WHERE paise IS NULL) END)::int AS "tripsWithoutCost"
        FROM x
        GROUP BY GROUPING SETS ((key), ())
        ORDER BY grouping(key) DESC, ${order}
        LIMIT ${MAX_GROUPS + 1}`,
      this.newest('TRIP'),
    ]);
    return { rows, costedUntil };
  }

  // ── Monthly suggestions ──

  measured(
    from: string,
    to: string,
  ): Promise<(Measured & { warehouseId: string; vehicleTypeCode: string })[]> {
    return this.db.$queryRaw`
      WITH ${costCte(from, to)},
      fee AS (
        SELECT "tripCostId", sum("fullFeePaise") AS paise, count(*) AS orders
        FROM "logistics_delivery_facts"
        WHERE "carriesFee" AND "day" BETWEEN ${from}::date AND ${to}::date GROUP BY 1)
      SELECT c."warehouseId", c."vehicleTypeCode", count(*)::int AS trips,
             count(DISTINCT (coalesce(c."vehicleId", c."id"), c."day"))::int AS days,
             sum(c."stops")::int AS stops, sum(c."km")::float8 AS km,
             sum(c."buyerKm")::float8 AS "buyerKm", coalesce(sum(c.paise), 0)::float8 AS "costPaise",
             coalesce(sum(c."stops") FILTER (WHERE c.paise IS NOT NULL), 0)::int AS "costedStops",
             coalesce(sum(fee.paise), 0)::float8 AS "feePaise",
             coalesce(sum(fee.orders), 0)::int AS "feeOrders"
      FROM cost c LEFT JOIN fee ON fee."tripCostId" = c."id"
      WHERE c."kind" = 'TRIP' AND c."vehicleTypeCode" IS NOT NULL
      GROUP BY 1, 2`;
  }

  /** One suggestion per month × warehouse × vehicle type, however often the job runs. */
  async createSuggestions(data: Prisma.LgxRateSuggestionCreateManyInput[]): Promise<number> {
    const { count } = await withPrismaErrors(() =>
      this.db.lgxRateSuggestion.createMany({ data, skipDuplicates: true }),
    );
    return count;
  }

  suggestions(q: {
    status?: string;
    month?: string;
    cursor?: string;
    limit: number;
  }): Promise<SuggestionRow[]> {
    const where = Prisma.join(
      [
        Prisma.sql`true`,
        ...(q.status === undefined ? [] : [Prisma.sql`s."status" = ${q.status}`]),
        ...(q.month === undefined ? [] : [Prisma.sql`s."month" = ${`${q.month}-01`}::date`]),
        ...(q.cursor === undefined ? [] : [Prisma.sql`s."id" < ${q.cursor}::uuid`]),
      ],
      ' AND ',
    );
    return this.db.$queryRaw<SuggestionRow[]>`
      SELECT s.*, w."name" AS "warehouseName", v."name" AS "vehicleName"
      FROM "logistics_rate_suggestions" s
      LEFT JOIN "logistics_warehouses" w ON w."warehouseId" = s."warehouseId"
      LEFT JOIN "logistics_vehicle_types" v ON v."id" = s."vehicleTypeId"
      WHERE ${where}
      ORDER BY s."id" DESC
      LIMIT ${q.limit}`;
  }

  async lockSuggestion(tx: Tx, id: string): Promise<SuggestionRow | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "logistics_rate_suggestions" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return rows.length === 0 ? null : tx.lgxRateSuggestion.findUnique({ where: { id } });
  }

  decide(
    tx: Tx,
    id: string,
    data: { status: 'APPLIED' | 'DISMISSED'; decidedBy: string; decisionReason: string },
  ): Promise<SuggestionRow> {
    return withPrismaErrors(() =>
      tx.lgxRateSuggestion.update({ where: { id }, data: { ...data, decidedAt: new Date() } }),
    );
  }
}
