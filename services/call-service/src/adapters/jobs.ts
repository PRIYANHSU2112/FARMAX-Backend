import type { Cradle } from '@fastify/awilix';
import { type ConnectionOptions, Queue, Worker } from 'bullmq';

export const JOBS_QUEUE = 'call-jobs';

/** BullMQ connection options from a redis:// URL (workers need maxRetriesPerRequest null). */
const queueConnection = (url: string): ConnectionOptions => {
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

export interface CallJob { name: 'lead-sla'; data: { bookingId: string } }

/**
 * Background work of call-service (D-79 P9). Delayed jobs, no polling: each job re-reads Postgres
 * under a status guard, so a late, early or double run is a no-op.
 *   lead-sla       at the lead's ackDueAt     not acknowledged → slaBreachedAt + escalation notice
 *   lead-digest    08:00 IST daily            today's open leads to users who turned the digest on
 *   lead-sweep     every 30 min               SLA checks a lost delayed job missed (Redis flush)
 */
export class JobsRuntime {
  private queue: Queue | undefined;
  private worker: Worker | undefined;

  constructor(private readonly cradle: Cradle) {}

  async start(): Promise<void> {
    const { config, logger } = this.cradle;
    const connection = queueConnection(config.REDIS_QUEUE_URL);
    this.queue = new Queue(JOBS_QUEUE, { connection, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 } });
    await this.queue.upsertJobScheduler('lead-digest', { pattern: '0 8 * * *', tz: 'Asia/Kolkata' }, { name: 'lead-digest' });
    await this.queue.upsertJobScheduler('lead-sweep', { every: 30 * 60_000 }, { name: 'lead-sweep' });
    this.worker = new Worker(
      JOBS_QUEUE,
      async (job) => {
        const leads = this.cradle.leadsService;
        switch (job.name) {
          case 'lead-sla':
            return leads.slaCheck((job.data as { bookingId: string }).bookingId);
          case 'lead-sweep':
            return leads.slaSweep();
          case 'lead-digest':
            return leads.digest();
          default:
            logger.warn({ job: job.name }, 'unknown call job');
            return undefined;
        }
      },
      { connection, concurrency: 1 },
    );
    this.worker.on('failed', (job, err) => {
      logger.error({ err, job: job?.name }, 'call job failed');
    });
  }

  /** One-shot job (no-op when jobs are off, e.g. tests; the sweep is the net). Deterministic id. */
  async schedule(job: CallJob, at: Date, key: string): Promise<void> {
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
      this.cradle.logger.warn({ err, job: job.name }, 'call job not scheduled; the sweep will run it');
    }
  }

  async stop(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
