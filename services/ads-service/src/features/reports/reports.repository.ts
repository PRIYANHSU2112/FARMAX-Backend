import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage, withPrismaErrors } from '@farmx/database';
import type { AdReportCadence, AdReportFormat, Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

const SCHEDULE = {
  id: true,
  advertiserId: true,
  userId: true,
  cadence: true,
  format: true,
  filters: true,
  nextRunAt: true,
  lastRunAt: true,
  active: true,
  createdAt: true,
} as const;

export type ScheduleRow = Prisma.AdReportScheduleGetPayload<{ select: typeof SCHEDULE }>;

/** ad_report_schedules: a vendor's weekly / monthly performance reports. */
export class ReportsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  async list(
    advertiserId: string,
    query: { cursor?: string; limit: number },
  ): Promise<Paginated<ScheduleRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.adReportSchedule.findMany({
        where: { advertiserId, active: true },
        select: SCHEDULE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...cursorArgs(query),
      }),
    );
    return toPage(rows, query.limit);
  }

  countActive(tx: Tx, advertiserId: string): Promise<number> {
    return tx.adReportSchedule.count({ where: { advertiserId, active: true } });
  }

  create(
    tx: Tx,
    data: {
      advertiserId: string;
      userId: string;
      cadence: AdReportCadence;
      format: AdReportFormat;
      filters: Prisma.InputJsonObject;
      nextRunAt: Date;
    },
  ): Promise<ScheduleRow> {
    return tx.adReportSchedule.create({ data, select: SCHEDULE });
  }

  /** Stops an advertiser's own schedule; false when there is none to stop. */
  async stop(advertiserId: string, id: string): Promise<boolean> {
    const n = await withPrismaErrors(() =>
      this.db.adReportSchedule.updateMany({
        where: { id, advertiserId, active: true },
        data: { active: false },
      }),
    );
    return n.count === 1;
  }

  /** Due schedules (partial index nextRunAt WHERE active). */
  due(now: Date, limit: number): Promise<ScheduleRow[]> {
    return withPrismaErrors(() =>
      this.db.adReportSchedule.findMany({
        where: { active: true, nextRunAt: { lte: now } },
        select: SCHEDULE,
        orderBy: { nextRunAt: 'asc' },
        take: limit,
      }),
    );
  }

  /** Moves a run on only if nobody else did (the run time is the guard). */
  async advance(tx: Tx, row: ScheduleRow, nextRunAt: Date, now: Date): Promise<boolean> {
    const n = await tx.adReportSchedule.updateMany({
      where: { id: row.id, active: true, nextRunAt: row.nextRunAt },
      data: { nextRunAt, lastRunAt: now },
    });
    return n.count === 1;
  }
}
