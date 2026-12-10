import type { Cradle } from '@fastify/awilix';
import { type ConnectionOptions, Queue, Worker } from 'bullmq';

export const JOBS_QUEUE = 'ads-jobs';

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

/** Delayed one-shot jobs (no per-minute polling, D-73 runtime limits). */
export type AdsJob =
  | { name: 'hold-expire'; data: { bookingId: string } }
  | { name: 'payment-expire'; data: { paymentId: string } }
  | { name: 'refund-fallback'; data: { refundId: string } }
  | { name: 'review-sla'; data: { bookingId: string } }
  | { name: 'hold-expiring'; data: { bookingId: string } }
  | { name: 'auto-release'; data: { bookingId: string } }
  | { name: 'settle'; data: { bookingId: string } }
  | { name: 'attribute-order'; data: { orderId: string } };

/** Daily jobs, IST (cron in Asia/Kolkata). */
const DAILY = [
  { id: 'ads-day-open', pattern: '5 0 * * *' },
  { id: 'ads-day-close', pattern: '55 23 * * *' },
  { id: 'ads-retention', pattern: '30 2 * * *' },
] as const;

/**
 * Background work of ads-service. Every job re-reads Postgres and works under an atomic status
 * guard, so a late, early or double run is a no-op; Redis only schedules.
 *   hold-expire      at holdExpiresAt          HELD past its hold, no open payment → DRAFT
 *   payment-expire   at payment expiry + 2 min live gateway check → apply or fail
 *   refund-fallback  on a refused refund       close it in payment-service → wallet cash
 *   hold-expiring    hold end − 3 min          tell the vendor
 *   auto-release     first day − 24 h          still in review → refund to wallet, RELEASED
 *   settle           last day + 8 days         freeze results, under-delivery credit request
 *   attribute-order  on order.confirmed.v1     order lines → last ad tap / sales-call lead
 *   ads-sweeper      every 15 min              safety net for all of the above (lost jobs) + due reports
 *   ads-day-open     00:05 IST                 farm recount (opt-out), depots, audience, conditions, → LIVE
 *   ads-day-close    23:55 IST                 downtime, ≥ 12 h credits, revenue, → COMPLETED
 *   ads-retention    02:30 IST                 raw events 30 days, farm rows 180 days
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
      'ads-sweeper',
      { every: 15 * 60_000 },
      { name: 'ads-sweeper' },
    );
    for (const d of DAILY)
      await this.queue.upsertJobScheduler(
        d.id,
        { pattern: d.pattern, tz: 'Asia/Kolkata' },
        { name: d.id },
      );
    this.worker = new Worker(
      JOBS_QUEUE,
      async (job) => {
        const data = job.data as Record<string, string>;
        switch (job.name) {
          case 'hold-expire':
            return this.cradle.bookingsService.expireHold(data.bookingId ?? '');
          case 'payment-expire':
            return this.cradle.paymentsService.expirePayment(data.paymentId ?? '');
          case 'refund-fallback':
            return this.cradle.paymentsService.refundFallback(data.refundId ?? '');
          case 'review-sla':
            return this.cradle.bookingsService.markSlaBreached(data.bookingId ?? '');
          case 'hold-expiring':
            return this.cradle.bookingsLifecycle.holdExpiring(data.bookingId ?? '');
          case 'auto-release':
            return this.cradle.bookingsLifecycle.autoRelease(data.bookingId ?? '');
          case 'settle':
            return this.cradle.bookingsLifecycle.settle(data.bookingId ?? '');
          case 'attribute-order':
            return this.cradle.trackingService.attributeOrder(data.orderId ?? '');
          case 'ads-sweeper':
            await this.cradle.bookingsService.expireHoldsDue();
            await this.cradle.bookingsService.slaSweep();
            await this.cradle.bookingsLifecycle.autoReleaseDue();
            await this.cradle.bookingsLifecycle.settleDue();
            await this.cradle.reportsService.sendDue();
            return this.cradle.paymentsService.sweep();
          case 'ads-day-open':
            await this.cradle.insightsService.countFarms();
            return this.cradle.servingService.dayOpen();
          case 'ads-day-close':
            return this.cradle.bookingsLifecycle.dayClose();
          case 'ads-retention':
            return this.cradle.trackingService.retention();
          default:
            logger.warn({ job: job.name }, 'unknown ads job');
            return undefined;
        }
      },
      { connection, concurrency: 1 },
    );
    this.worker.on('failed', (job, err) => {
      logger.error({ err, job: job?.name }, 'ads job failed');
    });
  }

  /**
   * Schedules a one-shot job (no-op when jobs are off, e.g. tests: the sweeper is the net).
   * The id is deterministic (name + key + time), so the same schedule is never queued twice.
   */
  async schedule(job: AdsJob, at: Date, key: string): Promise<void> {
    if (this.queue === undefined) return;
    const delay = Math.max(0, at.getTime() - Date.now());
    try {
      await this.queue.add(job.name, job.data, {
        jobId: `${job.name}_${key}_${String(at.getTime())}`,
        delay,
        removeOnComplete: true,
        removeOnFail: 100,
      });
    } catch (err) {
      this.cradle.logger.warn(
        { err, job: job.name },
        'ads job not scheduled; the sweeper will run it',
      );
    }
  }

  async stop(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
