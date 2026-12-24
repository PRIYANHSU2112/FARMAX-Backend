import type { Cradle } from '@fastify/awilix';
import { type ConnectionOptions, Queue, Worker } from 'bullmq';

export const JOBS_QUEUE = 'vendor-jobs';

/** BullMQ connection options from a redis:// URL (workers need maxRetriesPerRequest null). */
export const queueConnection = (url: string): ConnectionOptions => {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    ...(u.username === '' ? {} : { username: decodeURIComponent(u.username) }),
    ...(u.password === '' ? {} : { password: decodeURIComponent(u.password) }),
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
};

export type VendorJob =
  | { name: 'price-payable'; data: { titleEventId: string } }
  /** D-84: the shipment of an undue payable was delivered. */
  | { name: 'payable-due'; data: { titleEventId: string } }
  /** D-79: a saga run (backstop of the in-process kick). */
  | { name: 'saga-run'; data: { sagaId: string } }
  /** D-79 P5: parse + validate a product-information file. */
  | { name: 'product-info-parse'; data: { uploadId: string } }
  /** D-79 P10: build one report export (#102). */
  | { name: 'report-export'; data: { exportId: string } };

/** Cron of the daily run: one minute after the IST cut-off (`HH:mm`), so in-flight pricing commits. */
export const runCron = (cutoff: string): string => {
  const [h = 17, m = 0] = cutoff.split(':').map(Number);
  const at = (h * 60 + m + 1) % 1440;
  return `${String(at % 60)} ${String(Math.floor(at / 60))} * * *`;
};

/**
 * Background work of vendor-service. Every job re-reads Postgres under a status guard, so a late,
 * early or double run is a no-op; Redis only schedules.
 *   price-payable     3 s after a title event   read title facts, price → ACCRUED / ON_HOLD
 *   payable-due       3 s after a delivery      delivered units of an undue payable → due (D-84)
 *   vendor-sweeper    every 15 min              stuck PENDING_PRICING, undue payables not looked at for 6 h + exposure alert (once a day)
 *                                               + P6 dispatches / PO drafts the warehouse has not taken yet
 *   settlement-run    cut-off + 1 min IST       daily run per vendor (DRAFT)
 *   saga-run          backstop after a kick     D-79 saga pass (idempotent steps)
 *   product-info-parse right after an upload    D-79 P5 parse + validate the file (the sweeper retries stuck ones)
 *   vendor-daily      00:05 IST                 D-79 licence coverage recompute (expiry passes at midnight) + idle drafts → ABANDONED
 *                                               + P4 agreement expiry / term-end reminders + licence 90/60/30 reminders
 *                                               + P6 quotations past their validity → EXPIRED
 *   vendor-monthly    1st 06:00 IST             D-79 #111 registry-check task per ACTIVE vendor + P4 scorecard rollup (previous month)
 *   vendor-insights   02:30 IST                 D-79 P10 order geo + sales rollups (full on Sundays) → replenishment suggestions
 *   report-export     right after a request     D-79 P10 build one export (the sweeper retries lost / crashed ones,
 *                                               starts due report schedules and drops files past 24 h)
 */
export class JobsRuntime {
  private queue: Queue | undefined;
  private worker: Worker | undefined;

  constructor(private readonly cradle: Cradle) {}

  async start(): Promise<void> {
    const { config, logger } = this.cradle;
    const connection = queueConnection(config.REDIS_QUEUE_URL);
    this.queue = new Queue(JOBS_QUEUE, {
      connection,
      defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 },
    });
    await this.queue.upsertJobScheduler(
      'vendor-sweeper',
      { every: 15 * 60_000 },
      { name: 'vendor-sweeper' },
    );
    await this.queue.upsertJobScheduler(
      'vendor-daily',
      { pattern: '5 0 * * *', tz: 'Asia/Kolkata' },
      { name: 'vendor-daily' },
    );
    await this.queue.upsertJobScheduler(
      'vendor-monthly',
      { pattern: '0 6 1 * *', tz: 'Asia/Kolkata' },
      { name: 'vendor-monthly' },
    );
    await this.queue.upsertJobScheduler(
      'vendor-insights',
      { pattern: '30 2 * * *', tz: 'Asia/Kolkata' },
      { name: 'vendor-insights' },
    );
    await this.queue.upsertJobScheduler(
      'settlement-run',
      { pattern: runCron(config.SETTLEMENT_CUTOFF_IST), tz: 'Asia/Kolkata' },
      // Tried again for half an hour when the database or the TDS rule cannot be read.
      {
        name: 'settlement-run',
        opts: { attempts: 5, backoff: { type: 'exponential', delay: 120_000 } },
      },
    );
    this.worker = new Worker(
      JOBS_QUEUE,
      async (job) => {
        const c = this.cradle;
        switch (job.name) {
          case 'price-payable':
            return c.settlementPayables.priceByTitle(
              (job.data as { titleEventId: string }).titleEventId,
            );
          case 'payable-due':
            return c.settlementPayables.dueByTitle(
              (job.data as { titleEventId: string }).titleEventId,
            );
          case 'vendor-sweeper':
            await c.settlementPayables.pricingSweep();
            await c.settlementPayables.dueSweep();
            await c.sagasService.sweep();
            await c.productInfoService.parseStuck();
            await c.purchaseOrdersService.retryDispatches();
            await c.quotationsService.retryPos();
            await c.reportsService.sweep();
            return c.settlementPayees.exposureCheck();
          case 'product-info-parse':
            return c.productInfoService.parse((job.data as { uploadId: string }).uploadId);
          case 'report-export':
            return c.reportsService.run((job.data as { exportId: string }).exportId);
          case 'vendor-insights':
            await c.settlementSales.nightly();
            return c.demandService.replenishAll();
          case 'saga-run':
            return c.sagasService.run((job.data as { sagaId: string }).sagaId);
          case 'vendor-daily':
            await c.settlementBills.closeDays();
            await c.applicationsService.abandonIdle();
            await c.profilesService.dailyRecompute();
            await c.agreementsService.daily();
            await c.quotationsService.expire();
            return c.licencesService.reminders();
          case 'vendor-monthly':
            await c.tasksService.monthlyRegistryTasks();
            return c.scorecardService.rollup();
          case 'settlement-run':
            return c.settlementRuns.generateDue();
          default:
            logger.warn({ job: job.name }, 'unknown vendor job');
            return undefined;
        }
      },
      { connection, concurrency: 1 },
    );
    this.worker.on('failed', (job, err) => {
      logger.error({ err, job: job?.name }, 'vendor job failed');
    });
  }

  /** One-shot job (no-op when jobs are off, e.g. tests: the sweeper is the net). Deterministic id. */
  async schedule(job: VendorJob, at: Date, key: string): Promise<void> {
    if (this.queue === undefined) return;
    try {
      await this.queue.add(job.name, job.data, {
        jobId: `${job.name}_${key}`,
        delay: Math.max(0, at.getTime() - Date.now()),
        attempts: 3,
        backoff: { type: 'exponential', delay: 10_000 },
        removeOnComplete: true,
        removeOnFail: 100,
      });
    } catch (err) {
      this.cradle.logger.warn(
        { err, job: job.name },
        'vendor job not scheduled; the sweeper will run it',
      );
    }
  }

  async stop(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
