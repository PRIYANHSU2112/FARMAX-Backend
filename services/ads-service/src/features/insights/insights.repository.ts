import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type CounterField = 'gmvPaise' | 'adTickets' | 'audienceChecks' | 'audienceBlocked';

export interface CounterTotals {
  gmvPaise: bigint;
  adTickets: number;
  audienceChecks: number;
  audienceBlocked: number;
  /** Last day-open recount in the range (null = none yet). */
  farms: number | null;
  optedOutFarms: number | null;
}

/** ad_daily_counters: one row per IST day, bumped by events and audience steps. */
export class InsightsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** Adds to one counter of a day (row created on first use). In the inbox tx for events. */
  async bump(
    day: string,
    field: CounterField,
    by: bigint | number,
    tx: Tx | Cradle['db'] = this.db,
  ): Promise<void> {
    const col = Prisma.raw(`"${field}"`);
    await tx.$executeRaw`
      INSERT INTO "ad_daily_counters" ("day", ${col}, "updatedAt")
      VALUES (${day}::date, ${by}, now() AT TIME ZONE 'UTC')
      ON CONFLICT ("day") DO UPDATE SET
        ${col} = "ad_daily_counters".${col} + EXCLUDED.${col}, "updatedAt" = EXCLUDED."updatedAt"`;
  }

  async setFarms(day: string, farms: number, optedOut: number): Promise<void> {
    await withPrismaErrors(
      () => this.db.$executeRaw`
      INSERT INTO "ad_daily_counters" ("day", "farms", "optedOutFarms", "updatedAt")
      VALUES (${day}::date, ${farms}, ${optedOut}, now() AT TIME ZONE 'UTC')
      ON CONFLICT ("day") DO UPDATE SET
        "farms" = EXCLUDED."farms", "optedOutFarms" = EXCLUDED."optedOutFarms",
        "updatedAt" = EXCLUDED."updatedAt"`,
    );
  }

  async totals(from: string, to: string): Promise<CounterTotals> {
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<CounterTotals[]>`
      SELECT coalesce(sum("gmvPaise"), 0)::bigint AS "gmvPaise",
             coalesce(sum("adTickets"), 0)::int AS "adTickets",
             coalesce(sum("audienceChecks"), 0)::int AS "audienceChecks",
             coalesce(sum("audienceBlocked"), 0)::int AS "audienceBlocked",
             (array_agg("farms" ORDER BY "day" DESC) FILTER (WHERE "farms" IS NOT NULL))[1] AS "farms",
             (array_agg("optedOutFarms" ORDER BY "day" DESC) FILTER (WHERE "farms" IS NOT NULL))[1] AS "optedOutFarms"
      FROM "ad_daily_counters" WHERE "day" BETWEEN ${from}::date AND ${to}::date`,
    );
    return (
      rows[0] ?? {
        gmvPaise: 0n,
        adTickets: 0,
        audienceChecks: 0,
        audienceBlocked: 0,
        farms: null,
        optedOutFarms: null,
      }
    );
  }
}
