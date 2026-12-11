import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

/** Same GMV rule as OrdersRepository (D-76): published price × units not cancelled, paid, not closed. */
const GMV = Prisma.sql`("itemSubtotal" - "cancelledGross")`;
const IN_GMV = Prisma.sql`o."paidAt" IS NOT NULL AND o."status" NOT IN ('REJECTED', 'CANCELLED', 'FAILED')`;
const LINE_GMV = Prisma.sql`(l."qty" - l."cancelledQty") * l."unitPrice"`;
const IST_MONTH = Prisma.sql`date_trunc('month', o."placedAt" + interval '5 hours 30 minutes')::date`;
/** Months between a cohort month and a later month. */
const AGE = Prisma.sql`((extract(year from age(m."month", c."cohort")) * 12 + extract(month from age(m."month", c."cohort"))))::int`;

export interface FarmMonthRow {
  month: string;
  farms: number;
  orders: number;
  gmv: string;
  /** GMV of the top 20 % of farms (by GMV) that month. */
  topGmv: string;
}

export interface FirstsRow {
  farms: number;
  repeat: number;
  crossCategory: number;
  medianDays: number | null;
}

export interface CohortCell {
  cohort: string;
  age: number;
  farms: number;
  /** Farms that ordered in every month from the first one up to this one. */
  streak: number;
  gmv: string;
}

export interface TerritoryRow {
  kind: 'district' | 'node';
  key: string | null;
  cohort: string;
  size: number;
  /** Farms of the cohort that ordered again in the month after their first (M1). */
  active: number;
}

export interface FarmRow {
  farmId: string;
  orders: number;
  gmv: string;
}

export interface PharmaRow {
  pharmaGmv: string;
  rxGmv: string;
}

export interface SelfServiceRow {
  orders: number;
  assisted: number;
  ticketed: number;
}

/**
 * D-76 Phase 3 reads and the nightly farm rollups. Owns `order_farm_months`, `order_farm_firsts`
 * and `order_support_links`; reads the orders feature's `orders` / `order_lines`.
 */
export class OrdersMetricsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /**
   * Full rebuild of both farm rollups in one transaction (readers see the old rows until commit).
   * The advisory lock makes a second runner wait and rebuild again: same rows, never doubled.
   */
  async rebuildFarmRollups(tx: Tx): Promise<{ farmMonths: number; farms: number }> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('order-metrics-rollup'))`;
    await tx.$executeRaw`DELETE FROM "order_farm_months"`;
    const farmMonths = await tx.$executeRaw`
      INSERT INTO "order_farm_months" ("farmId", "month", "orders", "gmv")
      SELECT o."farmId", ${IST_MONTH}, COUNT(*)::int, SUM(${GMV})
      FROM "orders" o WHERE ${IN_GMV}
      GROUP BY 1, 2`;
    await tx.$executeRaw`DELETE FROM "order_farm_firsts"`;
    const farms = await tx.$executeRaw`
      WITH ranked AS (
        SELECT o."id", o."farmId", o."placedAt", o."nodeId", o."deliveryAddress"->>'district' AS "district",
          row_number() OVER (PARTITION BY o."farmId" ORDER BY o."placedAt", o."id") AS rn
        FROM "orders" o WHERE ${IN_GMV})
      INSERT INTO "order_farm_firsts" ("farmId", "firstAt", "secondAt", "crossCategory", "nodeId", "district")
      SELECT f."farmId", f."placedAt", s."placedAt",
        s."id" IS NOT NULL AND EXISTS (
          SELECT 1 FROM "order_lines" l2
          WHERE l2."orderId" = s."id" AND l2."qty" > l2."cancelledQty" AND l2."categoryPath"[1] IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM "order_lines" l1
              WHERE l1."orderId" = f."id" AND l1."categoryPath"[1] = l2."categoryPath"[1])),
        f."nodeId", left(f."district", 60)
      FROM ranked f LEFT JOIN ranked s ON s."farmId" = f."farmId" AND s.rn = 2
      WHERE f.rn = 1`;
    return { farmMonths, farms };
  }

  /** Farms with a GMV order since `gte` (live). */
  async activeFarms(gte: Date): Promise<number> {
    const [r] = await withPrismaErrors(
      () => this.db.$queryRaw<{ n: number }[]>`
        SELECT COUNT(DISTINCT o."farmId")::int AS n FROM "orders" o
        WHERE o."placedAt" >= ${gte} AND ${IN_GMV}`,
    );
    return r?.n ?? 0;
  }

  /** Per month in `months` (first days, YYYY-MM-01): farms, orders, GMV, GMV of the top 20 %. */
  async farmMonths(months: string[]): Promise<FarmMonthRow[]> {
    return await withPrismaErrors(
      () => this.db.$queryRaw<FarmMonthRow[]>`
        SELECT to_char(x."month", 'YYYY-MM') AS "month", COUNT(*)::int AS "farms",
          SUM(x."orders")::int AS "orders", SUM(x."gmv")::text AS "gmv",
          COALESCE(SUM(x."gmv") FILTER (WHERE x.rk <= ceil(x.n * 0.2)), 0)::text AS "topGmv"
        FROM (
          SELECT m."month", m."orders", m."gmv",
            row_number() OVER (PARTITION BY m."month" ORDER BY m."gmv" DESC, m."farmId") AS rk,
            COUNT(*) OVER (PARTITION BY m."month") AS n
          FROM "order_farm_months" m WHERE m."month" = ANY(${months}::date[])) x
        GROUP BY 1`,
    );
  }

  /** Repeat rate, median days from 1st to 2nd order, cross-category (as of the last rollup). */
  async firsts(): Promise<FirstsRow> {
    const [r] = await withPrismaErrors(
      () => this.db.$queryRaw<FirstsRow[]>`
        SELECT COUNT(*)::int AS "farms", COUNT("secondAt")::int AS "repeat",
          (COUNT(*) FILTER (WHERE "crossCategory"))::int AS "crossCategory",
          round((percentile_cont(0.5) WITHIN GROUP (
            ORDER BY extract(epoch FROM "secondAt" - "firstAt") / 86400))::numeric, 1)::float8 AS "medianDays"
        FROM "order_farm_firsts"`,
    );
    return r ?? { farms: 0, repeat: 0, crossCategory: 0, medianDays: null };
  }

  /** Cohort × months since first order, for cohorts first seen in [from, to] (months YYYY-MM-01). */
  async cohortCells(from: string, to: string): Promise<CohortCell[]> {
    return await withPrismaErrors(
      () => this.db.$queryRaw<CohortCell[]>`
        WITH c AS (
          SELECT "farmId", MIN("month") AS "cohort" FROM "order_farm_months"
          GROUP BY 1 HAVING MIN("month") BETWEEN ${from}::date AND ${to}::date),
        m AS (
          SELECT m."farmId", m."month", m."gmv", c."cohort", ${AGE} AS "age",
            row_number() OVER (PARTITION BY m."farmId" ORDER BY m."month") - 1 AS "seq"
          FROM "order_farm_months" m JOIN c ON c."farmId" = m."farmId"
          WHERE m."month" <= ${to}::date)
        SELECT to_char("cohort", 'YYYY-MM') AS "cohort", "age", COUNT(*)::int AS "farms",
          (COUNT(*) FILTER (WHERE "seq" = "age"))::int AS "streak", SUM("gmv")::text AS "gmv"
        FROM m GROUP BY "cohort", "age" ORDER BY 1, 2`,
    );
  }

  /** Per district and per node and cohort in [from, to]: size, and farms that ordered again the month after (M1). */
  async territory(from: string, to: string): Promise<TerritoryRow[]> {
    return await withPrismaErrors(
      () => this.db.$queryRaw<TerritoryRow[]>`
        WITH c AS (
          SELECT f."farmId", f."district", f."nodeId"::text AS "node",
            date_trunc('month', f."firstAt" + interval '5 hours 30 minutes')::date AS "cohort",
            EXISTS (SELECT 1 FROM "order_farm_months" m
                    WHERE m."farmId" = f."farmId"
                      AND m."month" = (date_trunc('month', f."firstAt" + interval '5 hours 30 minutes') + interval '1 month')::date) AS "active"
          FROM "order_farm_firsts" f
          WHERE f."firstAt" >= (${from}::date - interval '5 hours 30 minutes')
            AND f."firstAt" < (${to}::date + interval '1 month' - interval '5 hours 30 minutes'))
        SELECT 'district' AS "kind", "district" AS "key", to_char("cohort", 'YYYY-MM') AS "cohort",
          COUNT(*)::int AS "size", (COUNT(*) FILTER (WHERE "active"))::int AS "active"
        FROM c GROUP BY 2, 3
        UNION ALL
        SELECT 'node', "node", to_char("cohort", 'YYYY-MM'),
          COUNT(*)::int, (COUNT(*) FILTER (WHERE "active"))::int
        FROM c GROUP BY 2, 3
        ORDER BY 1, 2, 3`,
    );
  }

  /** Farms of `month` by GMV (desc), keyset after (gmv, farmId); optionally one cohort only. */
  async farmRows(
    month: string,
    cohort: string | undefined,
    after: { gmv: string; farmId: string } | undefined,
    limit: number,
  ): Promise<FarmRow[]> {
    return await withPrismaErrors(
      () => this.db.$queryRaw<FarmRow[]>`
        SELECT m."farmId", m."orders", m."gmv"::text AS "gmv"
        FROM "order_farm_months" m
        WHERE m."month" = ${month}::date
          ${
            cohort === undefined
              ? Prisma.empty
              : Prisma.sql`AND (SELECT MIN(x."month") FROM "order_farm_months" x WHERE x."farmId" = m."farmId") = ${cohort}::date`
          }
          ${
            after === undefined
              ? Prisma.empty
              : Prisma.sql`AND (m."gmv", m."farmId") < (${after.gmv}::numeric, ${after.farmId}::uuid)`
          }
        ORDER BY m."gmv" DESC, m."farmId" DESC
        LIMIT ${limit}`,
    );
  }

  /** K4 parts over GMV orders placed in [gte, lt): pharma line GMV and the part with an Rx. */
  async pharma(gte: Date, lt: Date, pharmaCategoryIds: readonly string[]): Promise<PharmaRow> {
    const [r] = await withPrismaErrors(
      () => this.db.$queryRaw<PharmaRow[]>`
        SELECT COALESCE(SUM(${LINE_GMV}), 0)::text AS "pharmaGmv",
          COALESCE(SUM(${LINE_GMV}) FILTER (WHERE l."rxId" IS NOT NULL), 0)::text AS "rxGmv"
        FROM "orders" o JOIN "order_lines" l ON l."orderId" = o."id"
        WHERE o."placedAt" >= ${gte} AND o."placedAt" < ${lt} AND ${IN_GMV}
          AND (l."rxRequired" OR l."categoryPath" && ${pharmaCategoryIds as string[]}::uuid[])`,
    );
    return r ?? { pharmaGmv: '0', rxGmv: '0' };
  }

  /** K9 parts over GMV orders placed in [gte, lt): assisted orders and those with a ticket ≤ 7 d. */
  async selfService(gte: Date, lt: Date): Promise<SelfServiceRow> {
    const [r] = await withPrismaErrors(
      () => this.db.$queryRaw<SelfServiceRow[]>`
        SELECT COUNT(*)::int AS "orders",
          (COUNT(*) FILTER (WHERE o."channel" = 'ASSISTED'))::int AS "assisted",
          (COUNT(*) FILTER (WHERE o."channel" <> 'ASSISTED' AND s."ticketAt" <= o."placedAt" + interval '7 days'))::int AS "ticketed"
        FROM "orders" o LEFT JOIN "order_support_links" s ON s."orderId" = o."id"
        WHERE o."placedAt" >= ${gte} AND o."placedAt" < ${lt} AND ${IN_GMV}`,
    );
    return r ?? { orders: 0, assisted: 0, ticketed: 0 };
  }

  /** Variants with a unit sold (GMV orders) since `gte`. */
  async soldVariants(gte: Date): Promise<string[]> {
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<{ variantId: string }[]>`
        SELECT DISTINCT l."variantId" FROM "orders" o JOIN "order_lines" l ON l."orderId" = o."id"
        WHERE o."placedAt" >= ${gte} AND ${IN_GMV} AND l."qty" > l."cancelledQty"`,
    );
    return rows.map((r) => r.variantId);
  }

  /** D-76 #14: first GMV order time per variant (variants never sold are left out). */
  async firstSales(variantIds: readonly string[]): Promise<Map<string, Date>> {
    if (variantIds.length === 0) return new Map();
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<{ variantId: string; at: Date }[]>`
        SELECT l."variantId", min(o."placedAt") AS "at"
        FROM "order_lines" l JOIN "orders" o ON o."id" = l."orderId"
        WHERE l."variantId" = ANY(${[...variantIds]}::uuid[]) AND ${IN_GMV} AND l."qty" > l."cancelledQty"
        GROUP BY 1`,
    );
    return new Map(rows.map((r) => [r.variantId, r.at]));
  }

  /** GMV orders placed in [gte, lt) (support load denominator). */
  async orderCount(gte: Date, lt: Date): Promise<number> {
    const [r] = await withPrismaErrors(
      () => this.db.$queryRaw<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM "orders" o
        WHERE o."placedAt" >= ${gte} AND o."placedAt" < ${lt} AND ${IN_GMV}`,
    );
    return r?.n ?? 0;
  }

  /** K9: the first ticket about an order wins (a redelivered or later ticket changes nothing). */
  async linkTicket(tx: Tx, orderId: string, ticketId: string, at: Date): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO "order_support_links" ("orderId", "ticketId", "ticketAt")
      VALUES (${orderId}::uuid, ${ticketId}::uuid, ${at})
      ON CONFLICT ("orderId") DO UPDATE SET "ticketId" = EXCLUDED."ticketId", "ticketAt" = EXCLUDED."ticketAt"
      WHERE EXCLUDED."ticketAt" < "order_support_links"."ticketAt"`;
  }

  /** D-76 #2: replace the order's attributed lines unless a newer snapshot is already stored. */
  async setAdLines(
    tx: Tx,
    orderId: string,
    lines: readonly { variantId: string; kind: string; quantity: number; reversed: boolean }[],
    at: Date,
  ): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${orderId}, 76))`;
    const newest = await tx.orderAdLine.findFirst({
      where: { orderId },
      select: { at: true },
      orderBy: { at: 'desc' },
    });
    if (newest !== null && newest.at > at) return;
    await tx.orderAdLine.deleteMany({ where: { orderId } });
    // Line GMV now: the snapshot follows the order's own cancel, so cancelledQty is already in.
    await tx.$executeRaw`
      INSERT INTO "order_ad_lines" ("orderId", "variantId", "kind", "quantity", "reversed", "at", "placedAt", "channel", "gmv")
      SELECT o."id", x."variantId", x."kind", x."quantity", x."reversed", ${at}, o."placedAt", o."channel",
        COALESCE((SELECT SUM(LEAST(x."quantity", l."qty" - l."cancelledQty") * l."unitPrice")
                  FROM "order_lines" l WHERE l."orderId" = o."id" AND l."variantId" = x."variantId"), 0)
      FROM "orders" o,
        jsonb_to_recordset(${JSON.stringify(lines)}::jsonb) AS x("variantId" uuid, "kind" text, "quantity" int, "reversed" boolean)
      WHERE o."id" = ${orderId}::uuid`;
  }
}
