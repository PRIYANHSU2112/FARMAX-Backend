import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { PricedCode } from '../placements/index.js';

/** One seat set: a placement in one scope (category for P2/P3, '' otherwise). */
export interface SeatKey {
  placementCode: PricedCode;
  scopeKey: string;
}

export interface SeatRow {
  mandalKey: string;
  /** `YYYY-MM-DD` */
  day: string;
  capacity: number;
  held: number;
  sold: number;
}

/**
 * ad_seats: one row per (placement, scope, mandal, day). Every write locks its rows in
 * (mandal, day) order first, so two bookings over overlapping mandals never deadlock, and the
 * CHECK `held + sold <= capacity` is the last line of defence.
 */
export class SeatsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /**
   * Creates missing rows (capacity from the card in force; an existing row never drops below its
   * taken seats), locks every row in key order and returns them as they are now.
   */
  upsertLocked(
    tx: Tx,
    key: SeatKey,
    mandalKeys: readonly string[],
    days: readonly string[],
    capacity: number,
  ): Promise<SeatRow[]> {
    return tx.$queryRaw<SeatRow[]>`
      INSERT INTO "ad_seats" ("placementCode", "scopeKey", "mandalKey", "day", "capacity", "updatedAt")
      SELECT ${key.placementCode}::"AdPlacementCode", ${key.scopeKey}, m, d::date, ${capacity}, now() AT TIME ZONE 'UTC'
      FROM unnest(${[...mandalKeys]}::text[]) AS m CROSS JOIN unnest(${[...days]}::text[]) AS d
      ORDER BY m, d
      ON CONFLICT ("placementCode", "scopeKey", "mandalKey", "day") DO UPDATE
        SET "capacity" = GREATEST(EXCLUDED."capacity", "ad_seats"."held" + "ad_seats"."sold")
      RETURNING "mandalKey", to_char("day", 'YYYY-MM-DD') AS "day",
        "capacity"::int AS "capacity", "held"::int AS "held", "sold"::int AS "sold"`;
  }

  /** Locks existing rows in key order (release / sell). */
  async lock(
    tx: Tx,
    key: SeatKey,
    mandalKeys: readonly string[],
    days: readonly string[],
  ): Promise<void> {
    await tx.$queryRaw`
      SELECT 1 FROM "ad_seats"
      WHERE "placementCode" = ${key.placementCode}::"AdPlacementCode" AND "scopeKey" = ${key.scopeKey}
        AND "mandalKey" = ANY(${[...mandalKeys]}::text[]) AND "day" = ANY(${[...days]}::date[])
      ORDER BY "mandalKey", "day" FOR UPDATE`;
  }

  /** held + 1 on every row with a free seat; returns how many rows moved. */
  async hold(
    tx: Tx,
    key: SeatKey,
    mandalKeys: readonly string[],
    days: readonly string[],
  ): Promise<number> {
    return await tx.$executeRaw`
      UPDATE "ad_seats" SET "held" = "held" + 1, "updatedAt" = now() AT TIME ZONE 'UTC'
      WHERE "placementCode" = ${key.placementCode}::"AdPlacementCode" AND "scopeKey" = ${key.scopeKey}
        AND "mandalKey" = ANY(${[...mandalKeys]}::text[]) AND "day" = ANY(${[...days]}::date[])
        AND "held" + "sold" < "capacity"`;
  }

  /** held − 1 (a hold ends) or held → sold (paid); returns how many rows moved. */
  async move(
    tx: Tx,
    key: SeatKey,
    mandalKeys: readonly string[],
    days: readonly string[],
    step: 'RELEASE_HELD' | 'SELL' | 'RELEASE_SOLD',
  ): Promise<number> {
    const where = (column: 'held' | 'sold') => `"${column}" > 0`;
    const set =
      step === 'RELEASE_HELD'
        ? '"held" = "held" - 1'
        : step === 'SELL'
          ? '"held" = "held" - 1, "sold" = "sold" + 1'
          : '"sold" = "sold" - 1';
    return await tx.$executeRawUnsafe(
      `UPDATE "ad_seats" SET ${set}, "updatedAt" = now() AT TIME ZONE 'UTC'
       WHERE "placementCode" = $1::"AdPlacementCode" AND "scopeKey" = $2
         AND "mandalKey" = ANY($3::text[]) AND "day" = ANY($4::date[])
         AND ${where(step === 'RELEASE_SOLD' ? 'sold' : 'held')}`,
      key.placementCode,
      key.scopeKey,
      [...mandalKeys],
      [...days],
    );
  }

  /** Rows of some mandals over a day range (calendar and quotes; no lock). */
  load(key: SeatKey, mandalKeys: readonly string[], from: string, to: string): Promise<SeatRow[]> {
    return this.db.$queryRaw<SeatRow[]>`
      SELECT "mandalKey", to_char("day", 'YYYY-MM-DD') AS "day",
        "capacity"::int AS "capacity", "held"::int AS "held", "sold"::int AS "sold"
      FROM "ad_seats"
      WHERE "placementCode" = ${key.placementCode}::"AdPlacementCode" AND "scopeKey" = ${key.scopeKey}
        AND "mandalKey" = ANY(${[...mandalKeys]}::text[])
        AND "day" BETWEEN ${from}::date AND ${to}::date`;
  }

  /** Seats sold per placement and IST week of days in [from, to], and categories in use (index day). */
  fill(
    from: string,
    to: string,
  ): Promise<{ placementCode: string; week: string; sold: number; scopes: number }[]> {
    return this.db.$queryRaw<
      { placementCode: string; week: string; sold: number; scopes: number }[]
    >`
      SELECT "placementCode"::text AS "placementCode",
             to_char(date_trunc('week', "day"), 'YYYY-MM-DD') AS "week",
             sum("sold")::int AS "sold", count(DISTINCT "scopeKey")::int AS "scopes"
      FROM "ad_seats" WHERE "day" BETWEEN ${from}::date AND ${to}::date
      GROUP BY 1, 2`;
  }
}
