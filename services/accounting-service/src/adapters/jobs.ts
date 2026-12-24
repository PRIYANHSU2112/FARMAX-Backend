import type { Cradle } from '@fastify/awilix';
import { type ConnectionOptions, Queue, Worker } from 'bullmq';

export const JOBS_QUEUE = 'accounting-jobs';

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

/**
 * Background work of accounting-service. Every job reads Postgres and posts by unique source keys, so
 * a late, early or double run changes nothing; Redis only schedules.
 *   sync-source      2 s after an event   read one source from where it stopped
 *   sync-all         every hour           read every source (fills the gaps of lost events)
 *   sync-retry       every 10 min         post the records that would not post
 *   accounting-daily 00:40 IST            deep re-read (3 days), checks, month-end entries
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
    await this.queue.upsertJobScheduler('sync-all', { every: 3_600_000 }, { name: 'sync-all' });
    await this.queue.upsertJobScheduler('sync-retry', { every: 600_000 }, { name: 'sync-retry' });
    await this.queue.upsertJobScheduler(
      'accounting-daily',
      { pattern: '40 0 * * *', tz: 'Asia/Kolkata' },
      { name: 'accounting-daily' },
    );
    this.worker = new Worker(
      JOBS_QUEUE,
      (job) => this.run(job.name, job.data as Record<string, unknown>),
      { connection, concurrency: 1, lockDuration: 120_000 },
    );
    this.worker.on('failed', (job, err) => {
      logger.error({ err, job: job?.name }, 'accounting job failed');
    });
  }

  async run(name: string, data: Record<string, unknown> = {}): Promise<unknown> {
    const c = this.cradle;
    switch (name) {
      case 'sync-source':
        return c.syncService.run(String(data.source));
      case 'sync-all':
        return c.syncService.runAll();
      case 'sync-retry':
        return c.syncService.retryOpen();
      case 'accounting-daily':
        return c.syncService.daily();
      case 'books-resync':
        return c.syncService.readAll();
      default:
        c.logger.warn({ job: name }, 'unknown accounting job');
        return undefined;
    }
  }

  /** Read a source soon; calls within the delay become one job. False when jobs are off (tests). */
  async poke(source: string, delayMs = 2_000): Promise<boolean> {
    if (this.queue === undefined) return false;
    try {
      await this.queue.add(
        'sync-source',
        { source },
        {
          // One read per source and 5 seconds; a later event still gets its own read.
          jobId: `sync-${source}-${String(Math.floor((Date.now() + delayMs) / 5_000))}`,
          delay: delayMs,
          attempts: 5,
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    } catch (err) {
      this.cradle.logger.warn(
        { err, source },
        'source read not scheduled; the hourly read makes it good',
      );
    }
    return true;
  }

  /** Read one source or all at once. False when jobs are off (tests). */
  async now(source: string | null): Promise<boolean> {
    if (this.queue === undefined) return false;
    await this.queue.add(
      source === null ? 'sync-all' : 'sync-source',
      { source },
      { jobId: `now-${source ?? 'all'}-${String(Math.floor(Date.now() / 5_000))}` },
    );
    return true;
  }

  /** After Rebuild: every source from its first row, then the month ends. */
  async resync(): Promise<void> {
    try {
      await this.queue?.add(
        'books-resync',
        {},
        { attempts: 3, backoff: { type: 'fixed', delay: 30_000 } },
      );
    } catch (err) {
      this.cradle.logger.warn(
        { err },
        'full read not scheduled; the hourly read starts from the first record',
      );
    }
  }

  async stop(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
