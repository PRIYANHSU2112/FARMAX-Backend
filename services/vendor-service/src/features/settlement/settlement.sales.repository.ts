import type { Cradle } from '@fastify/awilix';

export interface WeekRow {
  variantId: string;
  nodeId: string;
  weekStart: Date;
  qty: number;
}
export interface MonthRow {
  variantId: string;
  district: string;
  month: Date;
  qty: number;
  farms: number;
}

export interface SkuSales {
  variantId: string;
  units: number;
  grossPaise: bigint;
  orders: number;
}

const ZERO_NODE = '00000000-0000-0000-0000-000000000000';
/** IST calendar instant of a UTC `timestamp` column. */
const IST = (expr: string) => `((${expr} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')`;

/**
 * D-79 P10 sales read models of the settlement feature (it owns vendor_payables): buyer geo per order
 * and weekly / monthly own-sales rollups. Payables are only read here (never locked or updated), so
 * settlement runs never wait on these jobs.
 */
export class SettlementSalesRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  /** Orders of sales since `since` with no geo row yet (≤ limit). */
  async geoPending(since: Date, limit: number): Promise<string[]> {
    const rows = await this.deps.db.$queryRaw<{ orderId: string }[]>`
      SELECT DISTINCT p."orderId" FROM "vendor_payables" p
      WHERE p."occurredAt" >= ${since} AND p."orderId" IS NOT NULL AND p."kind" IN ('TRANSFER', 'REVERSAL')
        AND NOT EXISTS (SELECT 1 FROM "vendor_order_geo" g WHERE g."orderId" = p."orderId")
      LIMIT ${limit}`;
    return rows.map((r) => r.orderId);
  }

  async saveGeo(rows: readonly { orderId: string; farmId: string | null; district: string | null }[]): Promise<number> {
    return (await this.deps.db.vndOrderGeo.createMany({ data: [...rows], skipDuplicates: true })).count;
  }

  async hasRollups(): Promise<boolean> {
    const [w, m] = await Promise.all([this.deps.db.vndDemandWeek.findFirst({ select: { vendorId: true } }), this.deps.db.vndDemandMonth.findFirst({ select: { vendorId: true } })]);
    return w !== null && m !== null;
  }

  /** Rebuild the weeks from `fromMonday` (IST) and the months from `fromMonth` (YYYY-MM-01) in one transaction. */
  async rebuild(fromMonday: string, fromMonth: string, weeksSince: Date, monthsSince: Date): Promise<{ weeks: number; months: number }> {
    const db = this.deps.db;
    const [, weeks, , months] = await db.$transaction([
      db.$executeRaw`DELETE FROM "vendor_demand_weeks" WHERE "weekStart" >= ${fromMonday}::date`,
      db.$executeRawUnsafe(
        `INSERT INTO "vendor_demand_weeks" ("vendorId", "variantId", "nodeId", "weekStart", "qty")
         SELECT "vendorId", "variantId", COALESCE("warehouseId", '${ZERO_NODE}'::uuid), date_trunc('week', ${IST('"occurredAt"')})::date,
                SUM(CASE WHEN "kind" = 'TRANSFER' THEN "qty" ELSE -"qty" END)::int
         FROM "vendor_payables"
         WHERE "kind" IN ('TRANSFER', 'REVERSAL') AND "variantId" IS NOT NULL AND "occurredAt" >= $1
         GROUP BY 1, 2, 3, 4`,
        weeksSince,
      ),
      db.$executeRaw`DELETE FROM "vendor_demand_months" WHERE "month" >= ${fromMonth}::date`,
      db.$executeRawUnsafe(
        `INSERT INTO "vendor_demand_months" ("vendorId", "variantId", "district", "month", "qty", "farms")
         SELECT p."vendorId", p."variantId", COALESCE(g."district", ''), date_trunc('month', ${IST('p."occurredAt"')})::date,
                SUM(CASE WHEN p."kind" = 'TRANSFER' THEN p."qty" ELSE -p."qty" END)::int,
                (COUNT(DISTINCT g."farmId") FILTER (WHERE p."kind" = 'TRANSFER'))::int
         FROM "vendor_payables" p
         LEFT JOIN "vendor_order_geo" g ON g."orderId" = p."orderId"
         WHERE p."kind" IN ('TRANSFER', 'REVERSAL') AND p."variantId" IS NOT NULL AND p."occurredAt" >= $1
         GROUP BY 1, 2, 3, 4`,
        monthsSince,
      ),
    ]);
    return { weeks, months };
  }

  /** Weekly rows of one vendor (optionally one SKU) since a Monday. */
  weeks(vendorId: string, since: string, variantId?: string): Promise<WeekRow[]> {
    return this.deps.db.vndDemandWeek.findMany({
      where: { vendorId, weekStart: { gte: new Date(`${since}T00:00:00Z`) }, ...(variantId === undefined ? {} : { variantId }) },
      select: { variantId: true, nodeId: true, weekStart: true, qty: true },
    });
  }

  /** Per SKU: first sale week and units in the last 52 weeks. */
  skuSummary(vendorId: string, yearAgo: string): Promise<{ variantId: string; firstWeek: Date; units: number }[]> {
    return this.deps.db.$queryRaw<{ variantId: string; firstWeek: Date; units: number }[]>`
      SELECT "variantId", MIN("weekStart") AS "firstWeek", COALESCE(SUM("qty") FILTER (WHERE "weekStart" >= ${yearAgo}::date), 0)::int AS "units"
      FROM "vendor_demand_weeks" WHERE "vendorId" = ${vendorId}::uuid
      GROUP BY "variantId"`;
  }

  /** Monthly rows of one vendor (optionally one SKU) from a month on. */
  months(vendorId: string, fromMonth: string, variantId?: string): Promise<MonthRow[]> {
    return this.deps.db.vndDemandMonth.findMany({
      where: { vendorId, month: { gte: new Date(`${fromMonth}T00:00:00Z`) }, ...(variantId === undefined ? {} : { variantId }) },
      select: { variantId: true, district: true, month: true, qty: true, farms: true },
    });
  }

  /** Units per month of one vendor (all packs) from a month on (home off-take). */
  monthTotals(vendorId: string, fromMonth: string): Promise<{ month: Date; qty: number }[]> {
    return this.deps.db.$queryRaw<{ month: Date; qty: number }[]>`
      SELECT "month", SUM("qty")::int AS "qty" FROM "vendor_demand_months"
      WHERE "vendorId" = ${vendorId}::uuid AND "month" >= ${fromMonth}::date
      GROUP BY "month"`;
  }

  /** Units and vendor sales value (paise, incl. GST; reversals are stored negative) per SKU between two instants. */
  salesBySku(vendorId: string, from: Date, to: Date): Promise<SkuSales[]> {
    return this.deps.db.$queryRaw<SkuSales[]>`
      SELECT "variantId", SUM(CASE WHEN "kind" = 'TRANSFER' THEN "qty" ELSE -"qty" END)::int AS "units",
             SUM("grossPaise" + "gstPaise")::bigint AS "grossPaise",
             COUNT(DISTINCT "orderId")::int AS "orders"
      FROM "vendor_payables"
      WHERE "vendorId" = ${vendorId}::uuid AND "kind" IN ('TRANSFER', 'REVERSAL') AND "variantId" IS NOT NULL
        AND "occurredAt" >= ${from} AND "occurredAt" < ${to}
      GROUP BY "variantId"
      ORDER BY 2 DESC
      LIMIT 10000`;
  }
}
