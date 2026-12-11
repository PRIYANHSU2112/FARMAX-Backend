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

export interface VendorJob {
  name: 'price-payable';
  data: { titleEventId: string };
}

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
 *   vendor-sweeper    every 15 min              stuck PENDING_PRICING + exposure alert (once a day)
 *   settlement-run    cut-off + 1 min IST       daily run per vendor (DRAFT)
 */
export class JobsRuntime {
  private queue: Queue | undefined;
  private worker: Worker | undefined;

  constructor(private readonly cradle: Cradle) {}

  async start(): Promise<void> {
    const { config, logger } = this.cradle;
    const connection = queueConnection(config.REDIS_QUEUE_URL);
    this.queue = new Queue(JOBS_QUEUE, { connection, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 } });
    await this.queue.upsertJobScheduler('vendor-sweeper', { every: 15 * 60_000 }, { name: 'vendor-sweeper' });
    await this.queue.upsertJobScheduler('settlement-run', { pattern: runCron(config.SETTLEMENT_CUTOFF_IST), tz: 'Asia/Kolkata' }, { name: 'settlement-run' });
    this.worker = new Worker(
      JOBS_QUEUE,
      async (job) => {
        const c = this.cradle;
        switch (job.name) {
          case 'price-payable':
            return c.settlementPayables.priceByTitle((job.data as { titleEventId: string }).titleEventId);
          case 'vendor-sweeper':
            await c.settlementPayables.pricingSweep();
            return c.settlementPayees.exposureCheck();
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
      this.cradle.logger.warn({ err, job: job.name }, 'vendor job not scheduled; the sweeper will run it');
    }
  }

  async stop(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
