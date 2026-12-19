import { ServiceUnavailableError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';
import { type ConnectionOptions, Queue, Worker } from 'bullmq';

export const JOBS_QUEUE = 'logistics-jobs';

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

/** On-demand jobs (one at a time: the fixed jobId dedupes a second request while one waits). */
export type OnDemandJob = 'projections-resync' | 'eligibility-recompute' | 'statement-payouts';

/**
 * Jobs (one tick across ALL replicas):
 *   document-expiry        every hour  VERIFIED past valid-until → EXPIRED (+ eligibility), and
 *                                      30 / 7 / 1-day "due soon" notices
 *   shift-auto-close       every 10 min OPEN shifts past 14 h (36 h with a running trip) → AUTO_CLOSED
 *   delivery-sync          every minute CONFIRMING / FAILING stops → warehouse (backoff 1 … 30 min),
 *                          then trips whose shift ended while stops were syncing → complete
 *   statement-settle       hourly      build missing DRAFT statements; settle due ones (→ AWAITING_APPROVAL)
 *   statement-payouts      every 15 min + after approvals: APPROVED statements → RazorpayX payouts
 *   bank-housekeeping      hourly      delete passbook photos once the account is decided (≤ 7 days)
 *   delivery-costing       02:30 daily D-80: real cost of completed trips (margin report); from the
 *                                      3rd of a month also last month's rate suggestions
 *   projections-resync     on demand   page warehouse fleet master → driver / vehicle / trip copies
 *   eligibility-recompute  on demand   after the eligibility rules change (every driver + vehicle)
 *   lanes-rebuild          delayed     D-80: one warehouse's delivery lanes, 30 s after a change
 *                                      (jobId per change stamp; an older stamp skips); at start
 *                                      every warehouse still dirty is re-queued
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
      'document-expiry',
      { every: 60 * 60_000 },
      { name: 'document-expiry' },
    );
    await this.queue.upsertJobScheduler(
      'shift-auto-close',
      { every: 10 * 60_000 },
      { name: 'shift-auto-close' },
    );
    await this.queue.upsertJobScheduler(
      'delivery-sync',
      { every: 60_000 },
      { name: 'delivery-sync' },
    );
    await this.queue.upsertJobScheduler(
      'statement-settle',
      { every: 60 * 60_000 },
      { name: 'statement-settle' },
    );
    await this.queue.upsertJobScheduler(
      'statement-payouts',
      { every: 15 * 60_000 },
      { name: 'statement-payouts' },
    );
    await this.queue.upsertJobScheduler(
      'bank-housekeeping',
      { every: 60 * 60_000 },
      { name: 'bank-housekeeping' },
    );
    await this.queue.upsertJobScheduler(
      'delivery-costing',
      { pattern: '30 2 * * *', tz: 'Asia/Kolkata' },
      {
        name: 'delivery-costing',
        opts: { attempts: 3, backoff: { type: 'exponential', delay: 10 * 60_000 } },
      },
    );
    this.worker = new Worker(
      JOBS_QUEUE,
      async (job) => {
        switch (job.name) {
          case 'document-expiry':
            return this.cradle.documentsService.expireDue();
          case 'delivery-sync': {
            const synced = await this.cradle.visitsService.syncDue();
            // Trips whose shift ended while stops were syncing complete once those are done.
            return { synced, trips: await this.cradle.closingService.retryCompletions() };
          }
          case 'shift-auto-close':
            return this.cradle.shiftsService.autoClose();
          case 'statement-settle':
            return this.cradle.statementsService.settleDue();
          case 'statement-payouts':
            return this.cradle.statementsService.payoutDue();
          case 'bank-housekeeping':
            return this.cradle.bankService.housekeeping();
          case 'delivery-costing':
            return this.cradle.deliveryCostsService.run();
          case 'projections-resync':
            return this.cradle.projectionsService.resync();
          case 'eligibility-recompute':
            return this.cradle.documentsService.recomputeAll();
          case 'lanes-rebuild': {
            const d = job.data as { warehouseId: string; stamp: string };
            return this.cradle.deliveryRatesService.rebuildLanes(
              d.warehouseId,
              `lanes-${job.id ?? d.warehouseId}`,
              { stamp: new Date(d.stamp) },
            );
          }
          default:
            logger.warn({ job: job.name }, 'unknown logistics job');
            return undefined;
        }
      },
      { connection, concurrency: 1 },
    );
    this.worker.on('failed', (job, err) => {
      logger.error({ err, job: job?.name }, 'logistics job failed');
    });
    await this.cradle.deliveryRatesService.requeueDirtyLanes().catch((err: unknown) => {
      logger.error({ err }, 'lanes requeue failed');
    });
  }

  /**
   * D-80: queues one warehouse's lane rebuild for the change stamped `stamp` (a repeat of the same
   * stamp is the same jobId, so it dedupes). No-op when jobs are off (tests, scripts).
   */
  async enqueueLanes(warehouseId: string, stamp: Date, delayMs: number): Promise<void> {
    if (this.queue === undefined) return;
    await this.queue.add(
      'lanes-rebuild',
      { warehouseId, stamp: stamp.toISOString() },
      {
        jobId: `lanes-${warehouseId}-${stamp.getTime()}`,
        delay: delayMs,
        attempts: 5,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: true,
        removeOnFail: 100,
      },
    );
  }

  /** Queues an on-demand job (503 when jobs are off in this process, e.g. tests). */
  async enqueue(name: OnDemandJob): Promise<void> {
    if (this.queue === undefined) throw new ServiceUnavailableError('Background jobs are off');
    // Removed when done, so the next request can queue the same jobId again.
    await this.queue.add(
      name,
      {},
      {
        jobId: name,
        attempts: 3,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  }

  async stop(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
