import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type AdEventType = 'IMPRESSION' | 'CLICK' | 'ADD_TO_CART';

/** One verified app event with the farm-free cell it counts in. */
export interface IngestRow {
  id: string;
  bookingId: string;
  farmId: string;
  userId: string;
  productId: string | null;
  variantId: string | null;
  type: AdEventType;
  at: Date;
  /** IST day served (the frequency-cap day). */
  day: string;
  mandalKey: string;
  productionType: string;
}

export interface DeliveryTotals {
  impressions: number;
  clicks: number;
  addToCarts: number;
  reachFarms: number;
}

const DELETE_BATCH = 5000;
/** Booking-days moved into cells per retention statement (each one whole). */
const PURGE_BOOKING_DAYS = 5;

/** How report rows are grouped: one total, or per booking, mandal, production type or IST week. */
export type ReportKey = 'all' | 'booking' | 'mandal' | 'type' | 'week';

/** Report scope: bookings, an IST day range and optionally one territory's mandals. */
export interface ReportScope {
  bookingIds: readonly string[];
  from: string;
  to: string;
  /** `territoryCode:` — only that territory's mandals. */
  mandalPrefix?: string;
}

export interface DeliveryRow {
  key: string | null;
  impressions: number;
  clicks: number;
  addToCarts: number;
  /** Distinct farms that saw it (older than the farm-row window: a lower bound). */
  farms: number;
  /** Farm-days with a view (views per farm per day). */
  farmDays: number;
}

export interface OutcomeRow {
  /** '' = not known (an order or lead with no ad tap behind it). */
  key: string;
  /** Orders credited to an ad tap (7 days) and their GMV. */
  orders: number;
  gmvPaise: bigint;
  /** Orders credited to a sales-call lead that came from the ad (30 days). */
  leadOrders: number;
  leadGmvPaise: bigint;
  leads: number;
}

const DAY_KEY: Record<ReportKey, Prisma.Sql> = {
  all: Prisma.sql`''`,
  booking: Prisma.sql`"bookingId"::text`,
  mandal: Prisma.sql`"mandalKey"`,
  type: Prisma.sql`"productionType"`,
  week: Prisma.sql`to_char(date_trunc('week', "day"), 'YYYY-MM-DD')`,
};
const at = (col: string) =>
  Prisma.raw(`(("${col}" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')`);
const TIME_KEY = (col: string): Record<ReportKey, Prisma.Sql> => ({
  ...DAY_KEY,
  week: Prisma.sql`to_char(date_trunc('week', ${at(col)}), 'YYYY-MM-DD')`,
});
/** IST midnight of a day as the UTC instant the timestamp columns hold. */
const istStart = (day: string) => new Date(`${day}T00:00:00+05:30`);
const nextDay = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const mandalIn = (s: ReportScope) =>
  s.mandalPrefix === undefined
    ? Prisma.empty
    : Prisma.sql`AND "mandalKey" LIKE ${`${s.mandalPrefix}%`}`;

/** ad_tracking_events (30 days), ad_farm_reach_daily (180 days), delivery cells, attributions, leads. */
export class TrackingRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /**
   * One statement: events in (duplicates by id skipped), then the per-farm day rows of the new
   * ones only, impressions capped at `cap` (frequency cap holds even without Redis). Returns how
   * many events were new.
   */
  async ingest(rows: readonly IngestRow[], cap: number): Promise<number> {
    if (rows.length === 0) return 0;
    const col = <K extends keyof IngestRow>(k: K) => rows.map((r) => r[k]);
    const res = await withPrismaErrors(
      () => this.db.$queryRaw<{ accepted: number }[]>`
      WITH input AS (
        SELECT * FROM unnest(
          ${col('id')}::uuid[], ${col('bookingId')}::uuid[], ${col('farmId')}::uuid[],
          ${col('userId')}::uuid[], ${col('productId')}::uuid[], ${col('variantId')}::uuid[],
          ${col('type')}::text[], ${rows.map((r) => r.at.getTime())}::float8[],
          ${col('day')}::date[], ${col('mandalKey')}::text[], ${col('productionType')}::text[]
        ) AS t(id, booking_id, farm_id, user_id, product_id, variant_id, type, at_ms, day,
               mandal_key, production_type)
      ),
      ins AS (
        INSERT INTO "ad_tracking_events"
          ("id", "bookingId", "farmId", "userId", "productId", "variantId", "type", "at",
           "mandalKey", "productionType", "receivedAt")
        SELECT id, booking_id, farm_id, user_id, product_id, variant_id, type::"AdEventType",
               to_timestamp(at_ms / 1000.0) AT TIME ZONE 'UTC', mandal_key, production_type,
               now() AT TIME ZONE 'UTC'
        FROM input
        ON CONFLICT ("id") DO NOTHING
        RETURNING "id"
      ),
      agg AS (
        SELECT i.booking_id, i.day, i.farm_id, max(i.user_id::text)::uuid AS user_id,
               max(i.mandal_key) AS mandal_key, max(i.production_type) AS production_type,
               (count(*) FILTER (WHERE i.type = 'IMPRESSION'))::int AS impressions,
               (count(*) FILTER (WHERE i.type = 'CLICK'))::int AS clicks,
               (count(*) FILTER (WHERE i.type = 'ADD_TO_CART'))::int AS add_to_carts
        FROM input i JOIN ins ON ins."id" = i.id
        GROUP BY i.booking_id, i.day, i.farm_id
      ),
      reach AS (
        INSERT INTO "ad_farm_reach_daily"
          ("bookingId", "day", "farmId", "userId", "mandalKey", "productionType",
           "impressions", "clicks", "addToCarts")
        SELECT booking_id, day, farm_id, user_id, mandal_key, production_type,
               LEAST(impressions, ${cap}), clicks, add_to_carts
        FROM agg
        ON CONFLICT ("bookingId", "day", "farmId") DO UPDATE SET
          "impressions" = LEAST("ad_farm_reach_daily"."impressions" + EXCLUDED."impressions", ${cap}),
          "clicks" = "ad_farm_reach_daily"."clicks" + EXCLUDED."clicks",
          "addToCarts" = "ad_farm_reach_daily"."addToCarts" + EXCLUDED."addToCarts"
        RETURNING 1
      )
      SELECT (SELECT count(*) FROM ins)::int AS "accepted"`,
    );
    return res[0]?.accepted ?? 0;
  }

  /** Farm-free cells of a booking (one day, or all when `day` is null) from the farm rows. */
  async rollup(tx: Tx, bookingId: string, day: string | null): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO "ad_delivery_cells"
        ("bookingId", "day", "mandalKey", "productionType", "impressions", "clicks", "addToCarts", "farms")
      SELECT "bookingId", "day", "mandalKey", "productionType", sum("impressions")::int,
             sum("clicks")::int, sum("addToCarts")::int,
             (count(*) FILTER (WHERE "impressions" > 0))::int
      FROM "ad_farm_reach_daily"
      WHERE "bookingId" = ${bookingId}::uuid AND (${day}::date IS NULL OR "day" = ${day}::date)
      GROUP BY "bookingId", "day", "mandalKey", "productionType"
      ON CONFLICT ("bookingId", "day", "mandalKey", "productionType") DO UPDATE SET
        "impressions" = EXCLUDED."impressions", "clicks" = EXCLUDED."clicks",
        "addToCarts" = EXCLUDED."addToCarts", "farms" = EXCLUDED."farms"`;
  }

  async totals(tx: Tx, bookingId: string): Promise<DeliveryTotals> {
    const rows = await tx.$queryRaw<DeliveryTotals[]>`
      SELECT coalesce(sum("impressions"), 0)::int AS "impressions",
             coalesce(sum("clicks"), 0)::int AS "clicks",
             coalesce(sum("addToCarts"), 0)::int AS "addToCarts",
             (count(DISTINCT "farmId") FILTER (WHERE "impressions" > 0))::int AS "reachFarms"
      FROM "ad_farm_reach_daily" WHERE "bookingId" = ${bookingId}::uuid`;
    return rows[0] ?? { impressions: 0, clicks: 0, addToCarts: 0, reachFarms: 0 };
  }

  /**
   * Views, taps and farms of bookings over IST days. Days inside the farm-row window (`cutoff`,
   * 180 days) come from the farm rows (late events included); older days from the farm-free cells.
   */
  /** `farms: false` skips the distinct-farm count (the costly part) when only totals are needed. */
  async delivery(
    s: ReportScope,
    by: ReportKey,
    cutoff: string,
    farms = true,
  ): Promise<DeliveryRow[]> {
    if (s.bookingIds.length === 0) return [];
    const key = DAY_KEY[by];
    const distinctFarms = farms
      ? Prisma.sql`count(DISTINCT "farmId") FILTER (WHERE "impressions" > 0)`
      : Prisma.sql`0`;
    // shortcut: farms of days past the 180-day window are the busiest day's count (a lower bound), farm rows are gone by then.
    return withPrismaErrors(
      () => this.db.$queryRaw<DeliveryRow[]>`
      WITH recent AS (
        SELECT ${key} AS k, sum("impressions") AS i, sum("clicks") AS c, sum("addToCarts") AS a,
               ${distinctFarms} AS f,
               count(*) FILTER (WHERE "impressions" > 0) AS fd
        FROM "ad_farm_reach_daily"
        WHERE "bookingId" = ANY(${s.bookingIds}::uuid[]) ${mandalIn(s)}
          AND "day" >= GREATEST(${s.from}::date, ${cutoff}::date) AND "day" <= ${s.to}::date
        GROUP BY 1
      ),
      old AS (
        SELECT k, sum(i) AS i, sum(c) AS c, sum(a) AS a, max(f) AS f, sum(f) AS fd FROM (
          SELECT ${key} AS k, "day", sum("impressions") AS i, sum("clicks") AS c,
                 sum("addToCarts") AS a, sum("farms") AS f
          FROM "ad_delivery_cells"
          WHERE "bookingId" = ANY(${s.bookingIds}::uuid[]) ${mandalIn(s)}
            AND "day" >= ${s.from}::date AND "day" < LEAST(${cutoff}::date, ${nextDay(s.to)}::date)
          GROUP BY 1, 2
        ) d GROUP BY k
      )
      SELECT k AS "key", coalesce(sum(i), 0)::int AS "impressions", coalesce(sum(c), 0)::int AS "clicks",
             coalesce(sum(a), 0)::int AS "addToCarts", coalesce(sum(f), 0)::int AS "farms",
             coalesce(sum(fd), 0)::int AS "farmDays"
      FROM (SELECT * FROM recent UNION ALL SELECT * FROM old) u GROUP BY k`,
    );
  }

  /** Attributed orders (live: later cancellations show) and sales-call leads of bookings. */
  async outcomes(s: ReportScope, by: ReportKey): Promise<OutcomeRow[]> {
    if (s.bookingIds.length === 0) return [];
    const from = istStart(s.from);
    const to = istStart(nextDay(s.to));
    return withPrismaErrors(
      () => this.db.$queryRaw<OutcomeRow[]>`
      WITH o AS (
        SELECT coalesce(${TIME_KEY('orderedAt')[by]}, '') AS k,
               count(DISTINCT "orderId") FILTER (WHERE "kind" = 'AD') AS orders,
               coalesce(sum("amountPaise") FILTER (WHERE "kind" = 'AD'), 0) AS gmv,
               count(DISTINCT "orderId") FILTER (WHERE "kind" = 'LEAD') AS lead_orders,
               coalesce(sum("amountPaise") FILTER (WHERE "kind" = 'LEAD'), 0) AS lead_gmv
        FROM "ad_attributions"
        WHERE "bookingId" = ANY(${s.bookingIds}::uuid[]) AND "reversedAt" IS NULL ${mandalIn(s)}
          AND "orderedAt" >= ${from} AND "orderedAt" < ${to}
        GROUP BY 1
      ),
      l AS (
        SELECT coalesce(${TIME_KEY('createdAt')[by]}, '') AS k, count(*) AS leads
        FROM "ad_leads"
        WHERE "bookingId" = ANY(${s.bookingIds}::uuid[]) ${mandalIn(s)}
          AND "createdAt" >= ${from} AND "createdAt" < ${to}
        GROUP BY 1
      )
      SELECT coalesce(o.k, l.k) AS "key", coalesce(o.orders, 0)::int AS "orders",
             coalesce(o.gmv, 0)::bigint AS "gmvPaise", coalesce(o.lead_orders, 0)::int AS "leadOrders",
             coalesce(o.lead_gmv, 0)::bigint AS "leadGmvPaise", coalesce(l.leads, 0)::int AS "leads"
      FROM o FULL JOIN l ON l.k = o.k`,
    );
  }

  /** D-76 #71: orders placed in [from, to) credited to an ad tap (≤ 7 days before), not reversed. */
  async adOrders(from: Date, to: Date): Promise<{ orders: number; gmvPaise: bigint }> {
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<{ orders: number; gmvPaise: bigint }[]>`
      SELECT count(DISTINCT "orderId")::int AS "orders",
             coalesce(sum("amountPaise"), 0)::bigint AS "gmvPaise"
      FROM "ad_attributions"
      WHERE "orderedAt" >= ${from} AND "orderedAt" < ${to}
        AND "kind" = 'AD' AND "reversedAt" IS NULL`,
    );
    return rows[0] ?? { orders: 0, gmvPaise: 0n };
  }

  /** The user's last ad tap on a pack (or product) in [from, to] (index userId, type, at). */
  lastClick(
    userId: string,
    match: { variantId: string } | { productId: string } | null,
    from: Date,
    to: Date,
  ) {
    return withPrismaErrors(() =>
      this.db.adTrackingEvent.findFirst({
        where: { userId, type: 'CLICK', at: { gte: from, lte: to }, ...match },
        select: {
          bookingId: true,
          productId: true,
          at: true,
          mandalKey: true,
          productionType: true,
        },
        orderBy: { at: 'desc' },
      }),
    );
  }

  /** The user's last sales-call lead in [from, to] on this product or on none in particular. */
  lastLead(userId: string, productId: string | null, from: Date, to: Date) {
    return withPrismaErrors(() =>
      this.db.adLead.findFirst({
        where: {
          userId,
          createdAt: { gte: from, lte: to },
          OR: [{ productId: null }, ...(productId === null ? [] : [{ productId }])],
        },
        select: { id: true, bookingId: true, mandalKey: true, productionType: true },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  async productOf(variantId: string): Promise<string | null> {
    const row = await this.db.adProductState.findUnique({
      where: { variantId },
      select: { productId: true },
    });
    return row?.productId ?? null;
  }

  /** Returns the rows added (0 = already attributed). */
  async attribute(tx: Tx, rows: Prisma.AdAttributionCreateManyInput[]): Promise<number> {
    if (rows.length === 0) return 0;
    return (await tx.adAttribution.createMany({ data: rows, skipDuplicates: true })).count;
  }

  /** Order cancelled / rejected: all lines (null) or the cancelled quantities only. */
  async reverse(
    tx: Tx,
    orderId: string,
    lines: readonly { variantId: string; qty: number }[] | null,
  ): Promise<void> {
    const now = new Date();
    if (lines === null) {
      await tx.adAttribution.updateMany({
        where: { orderId, reversedAt: null },
        data: { reversedAt: now },
      });
      return;
    }
    for (const line of lines) {
      const row = await tx.adAttribution.findUnique({
        where: { orderId_variantId: { orderId, variantId: line.variantId } },
        select: { id: true, quantity: true, amountPaise: true, reversedAt: true },
      });
      if (row?.reversedAt !== null) continue;
      const left = row.quantity - line.qty;
      await tx.adAttribution.update({
        where: { id: row.id },
        data:
          left <= 0
            ? { reversedAt: now }
            : {
                quantity: left,
                amountPaise: (row.amountPaise * BigInt(left)) / BigInt(row.quantity),
              },
      });
    }
  }

  /** One writer per order: attribution, reversal and republish serialise, so snapshots go out in commit order. */
  async lockOrder(tx: Tx, orderId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${orderId}, 73))`;
  }

  /** D-76 #2: the order's attributions as ads.attribution_changed.v1 lines. */
  async snapshot(tx: Tx, orderId: string) {
    const rows = await tx.adAttribution.findMany({
      where: { orderId },
      select: { variantId: true, kind: true, quantity: true, reversedAt: true },
      orderBy: { variantId: 'asc' },
    });
    return rows.map((r) => ({
      variantId: r.variantId,
      kind: r.kind,
      quantity: r.quantity,
      reversed: r.reversedAt !== null,
    }));
  }

  /** Attributed order ids after `after`, in id order (republish pages; unique index orderId, variantId). */
  async attributedOrders(after: string | null, limit: number): Promise<string[]> {
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<{ orderId: string }[]>`
      SELECT DISTINCT "orderId" FROM "ad_attributions"
      ${after === null ? Prisma.empty : Prisma.sql`WHERE "orderId" > ${after}::uuid`}
      ORDER BY 1 LIMIT ${limit}`,
    );
    return rows.map((r) => r.orderId);
  }

  async addLead(tx: Tx, row: Prisma.AdLeadCreateManyInput): Promise<void> {
    await tx.adLead.createMany({ data: [row], skipDuplicates: true });
  }

  /** DPDP: a deleted user's events, farm rows and leads go (cells and orders hold no person). */
  async forgetUser(tx: Tx, userId: string): Promise<void> {
    await tx.adTrackingEvent.deleteMany({ where: { userId } });
    await tx.adFarmReachDaily.deleteMany({ where: { userId } });
    await tx.adLead.deleteMany({ where: { userId } });
  }

  /** Raw events older than `before`, in batches (index receivedAt). Returns rows deleted. */
  async purgeEvents(before: Date): Promise<number> {
    let total = 0;
    for (;;) {
      const n = await this.db.$executeRaw`
        DELETE FROM "ad_tracking_events" WHERE "id" IN (
          SELECT "id" FROM "ad_tracking_events" WHERE "receivedAt" < ${before} LIMIT ${DELETE_BATCH})`;
      total += n;
      if (n < DELETE_BATCH) return total;
    }
  }

  /**
   * Farm rows older than `beforeDay` move into their cells, whole booking-days at a time: each
   * batch deletes every row of up to 5 booking-days (≤ ~100k rows) and writes their cells from exactly those
   * rows in ONE statement. A booking-day is never half deleted, so a run that stops half way
   * loses nothing, and cells already written at settle get the same totals again (no doubling).
   * Returns rows moved.
   */
  async purgeReach(beforeDay: string): Promise<number> {
    let total = 0;
    for (;;) {
      const [moved] = await this.db.$queryRaw<[{ n: number }]>`
        WITH g AS (
          SELECT DISTINCT "bookingId", "day" FROM "ad_farm_reach_daily"
          WHERE "day" < ${beforeDay}::date LIMIT ${PURGE_BOOKING_DAYS}
        ),
        gone AS (
          DELETE FROM "ad_farm_reach_daily" r USING g
          WHERE r."bookingId" = g."bookingId" AND r."day" = g."day"
          RETURNING r."bookingId", r."day", r."mandalKey", r."productionType", r."impressions",
                    r."clicks", r."addToCarts"
        ),
        cells AS (
          INSERT INTO "ad_delivery_cells"
            ("bookingId", "day", "mandalKey", "productionType", "impressions", "clicks", "addToCarts", "farms")
          SELECT "bookingId", "day", "mandalKey", "productionType", sum("impressions")::int,
                 sum("clicks")::int, sum("addToCarts")::int,
                 (count(*) FILTER (WHERE "impressions" > 0))::int
          FROM gone GROUP BY 1, 2, 3, 4
          ON CONFLICT ("bookingId", "day", "mandalKey", "productionType") DO UPDATE SET
            "impressions" = EXCLUDED."impressions", "clicks" = EXCLUDED."clicks",
            "addToCarts" = EXCLUDED."addToCarts", "farms" = EXCLUDED."farms"
        )
        SELECT count(*)::int AS n FROM gone`;
      total += moved.n;
      if (moved.n === 0) return total;
    }
  }
}
