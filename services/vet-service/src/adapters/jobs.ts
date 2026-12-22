import type { Cradle } from '@fastify/awilix';
import { type ConnectionOptions, Queue, Worker } from 'bullmq';

import { PUSH_QUEUE } from './offline-push.js';
import { RTC_QUEUE } from './rtc-timers.js';

export const JOBS_QUEUE = 'vet-jobs';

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
 * Repeating jobs (one tick across ALL replicas; IST schedules):
 *   registration-expiry 00:30  ACTIVE / ON_LEAVE vets with a lapsed registration → BLOCKED, then
 *                             30 / 7 / 1-day expiry reminders (D-81, stage-based: sent once each)
 *   flock-reconcile    01:00  every ACTIVE flock: cached count == initialStrength + Σ ledger delta
 *   idempotency-purge  03:00  Idempotency-Key rows older than 7 days
 *   consult-tick       1 min  holds, payment windows, instant queue timeouts, accepted-not-started,
 *                             reminders (each row in its own transaction)
 *   consult-sweep      5 min  vets who never started a booked slot, idle sessions (auto-end)
 *   outbox-purge       04:00  published realtime outbox rows older than 7 days
 *   rx-expiry          hourly in-force prescriptions past their validity → EXPIRED
 *   notes-reminders    hourly unfinalized consultation notes: 12 h / 20 h reminders, 24 h overdue
 *   rx-reminders       hourly unbought prescriptions: 6 h / 24 h / 48 h reminder events
 *   rx-dispense-sweep  5 min  stale Rx reservations (order absent → release; dead after grace → release)
 *   repeat-cycles      hourly auto-repeat: prompt cycles opening for payment, skip unpaid past cut-off
 *   rx-line-refunds    1 min  over-cap / cancelled-Rx order lines → refund through order-service
 *   repeat-cancel      5 min  stopped auto-repeat plans: cancel the unpaid cycle orders, close the plan
 *   lab-tick           1 min  lab bookings: unpaid past the window → PAYMENT_FAILED, consent past its time → DECLINED
 *   rtc-sweep          5 min  in-app calls: rings past their time, connected calls with no heartbeat (safety net)
 * Plus the offline chat push worker (queue vet-chat-push, delayed jobs, one per conversation+user)
 * and the ring-timeout worker (queue vet-rtc, one delayed job per ringing call, D-81 P4).
 */
export class JobsRuntime {
  private queue: Queue | undefined;
  private worker: Worker | undefined;
  private pushWorker: Worker | undefined;
  private rtcWorker: Worker | undefined;

  constructor(private readonly cradle: Cradle) {}

  async start(): Promise<void> {
    const { config, logger } = this.cradle;
    const connection = queueConnection(config.REDIS_QUEUE_URL);
    this.queue = new Queue(JOBS_QUEUE, {
      connection,
      defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 },
    });
    await this.queue.upsertJobScheduler(
      'registration-expiry',
      { pattern: '30 0 * * *', tz: 'Asia/Kolkata' },
      { name: 'registration-expiry' },
    );
    await this.queue.upsertJobScheduler(
      'flock-reconcile',
      { pattern: '0 1 * * *', tz: 'Asia/Kolkata' },
      { name: 'flock-reconcile' },
    );
    await this.queue.upsertJobScheduler(
      'idempotency-purge',
      { pattern: '0 3 * * *', tz: 'Asia/Kolkata' },
      { name: 'idempotency-purge' },
    );
    await this.queue.upsertJobScheduler(
      'rx-expiry',
      { pattern: '5 * * * *', tz: 'Asia/Kolkata' },
      { name: 'rx-expiry' },
    );
    await this.queue.upsertJobScheduler(
      'rx-reminders',
      { pattern: '25 * * * *', tz: 'Asia/Kolkata' },
      { name: 'rx-reminders' },
    );
    await this.queue.upsertJobScheduler(
      'rx-dispense-sweep',
      { every: 5 * 60_000 },
      { name: 'rx-dispense-sweep' },
    );
    await this.queue.upsertJobScheduler(
      'rx-line-refunds',
      { every: 60_000 },
      { name: 'rx-line-refunds' },
    );
    await this.queue.upsertJobScheduler(
      'repeat-cancel',
      { every: 5 * 60_000 },
      { name: 'repeat-cancel' },
    );
    await this.queue.upsertJobScheduler('lab-tick', { every: 60_000 }, { name: 'lab-tick' });
    await this.queue.upsertJobScheduler(
      'repeat-cycles',
      { pattern: '35 * * * *', tz: 'Asia/Kolkata' },
      { name: 'repeat-cycles' },
    );
    await this.queue.upsertJobScheduler(
      'notes-reminders',
      { pattern: '15 * * * *', tz: 'Asia/Kolkata' },
      { name: 'notes-reminders' },
    );
    await this.queue.upsertJobScheduler(
      'outbox-purge',
      { pattern: '0 4 * * *', tz: 'Asia/Kolkata' },
      { name: 'outbox-purge' },
    );
    await this.queue.upsertJobScheduler(
      'consult-tick',
      { every: 60_000 },
      { name: 'consult-tick' },
    );
    await this.queue.upsertJobScheduler(
      'consult-sweep',
      { every: 5 * 60_000 },
      { name: 'consult-sweep' },
    );
    await this.queue.upsertJobScheduler('rtc-sweep', { every: 5 * 60_000 }, { name: 'rtc-sweep' });
    this.worker = new Worker(
      JOBS_QUEUE,
      async (job) => {
        switch (job.name) {
          case 'registration-expiry': {
            const expiry = await this.cradle.vetsService.blockExpiredRegistrations();
            return { ...expiry, ...(await this.cradle.vetsService.remindRegistrations()) };
          }
          case 'flock-reconcile':
            return this.cradle.flocksService.reconcileAll();
          case 'idempotency-purge':
            return this.cradle.idempotencyService.purgeOlderThan(7);
          case 'consult-tick':
            return this.cradle.consultationsLifecycle.tick();
          case 'consult-sweep':
            return this.cradle.consultationsLifecycle.sweep();
          case 'rx-expiry':
            return this.cradle.prescriptionsService.expireDue();
          case 'rx-reminders':
            return this.cradle.prescriptionsService.unboughtReminders();
          case 'rx-dispense-sweep':
            return this.cradle.dispensingService.sweep();
          case 'rx-line-refunds':
            return this.cradle.dispensingService.refundLines();
          case 'repeat-cancel':
            return this.cradle.repeatsService.finishCancelling();
          case 'lab-tick':
            return this.cradle.labsService.tick();
          case 'repeat-cycles':
            return this.cradle.repeatsService.tick();
          case 'notes-reminders':
            return this.cradle.clinicalService.notesReminders();
          case 'outbox-purge':
            return this.cradle.realtimeService.purgePublished(7);
          case 'rtc-sweep':
            return this.cradle.rtcService.sweep();
          default:
            logger.warn({ job: job.name }, 'unknown vet job');
            return undefined;
        }
      },
      { connection, concurrency: 1 },
    );
    this.worker.on('failed', (job, err) => {
      logger.error({ err, job: job?.name }, 'vet job failed');
    });
    // Offline chat push: re-checks access + delivery; re-schedules from 'completed' (the job id is
    // free again by then) when more messages arrived while it ran (D-63 #46).
    this.pushWorker = new Worker(
      PUSH_QUEUE,
      async (job) => {
        const { conversationId, userId } = job.data as { conversationId: string; userId: string };
        return this.cradle.chatService.offlineCheck(conversationId, userId);
      },
      { connection, concurrency: 4 },
    );
    this.pushWorker.on('completed', (job, result: { reschedule?: boolean } | undefined) => {
      if (result?.reschedule !== true) return;
      const { conversationId, userId } = job.data as { conversationId: string; userId: string };
      void this.cradle.offlinePushQueue.schedule(conversationId, userId).catch((err: unknown) => {
        logger.warn({ err }, 'offline push re-schedule failed');
      });
    });
    this.pushWorker.on('failed', (job, err) => {
      logger.warn({ err, job: job?.id }, 'offline push failed');
    });
    // D-81 P4: a ring nobody answered → MISSED (the job is removed on answer / decline / cancel).
    this.rtcWorker = new Worker(
      RTC_QUEUE,
      async (job) =>
        this.cradle.rtcService.ringTimeout((job.data as { sessionId: string }).sessionId),
      { connection, concurrency: 4 },
    );
    this.rtcWorker.on('failed', (job, err) => {
      logger.warn({ err, job: job?.id }, 'ring timeout failed');
    });
  }

  async stop(): Promise<void> {
    await this.rtcWorker?.close();
    await this.pushWorker?.close();
    await this.worker?.close();
    await this.queue?.close();
  }
}
