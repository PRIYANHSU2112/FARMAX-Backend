import type { Logger } from '@farmx/common/logger';
import { Queue } from 'bullmq';

import type { VetConfig } from '../config/index.js';
import { queueConnection } from './jobs.js';

export const RTC_QUEUE = 'vet-rtc';

/** BullMQ custom job ids may not contain ':' (D-81 decision 13). */
export const ringJobId = (sessionId: string) => `rtc-ring-${sessionId}`;

/**
 * D-81 P4 ring timeout: one delayed job per ringing session (fixed id, so a repeat is ignored).
 * Scheduled by any process (an api-only replica too); the worker runs where JOBS_ENABLED is on.
 * Answer / decline / cancel remove it; a job that fires late finds the session moved on and does
 * nothing. The 5-minute rtc-sweep is only the safety net. Off in tests (no Redis).
 */
export class RtcTimers {
  private queue: Queue | undefined;

  constructor(private readonly deps: { config: Readonly<VetConfig>; logger: Logger }) {}

  private get enabled() {
    return this.deps.config.NODE_ENV !== 'test';
  }

  private q(): Queue {
    this.queue ??= new Queue(RTC_QUEUE, {
      connection: queueConnection(this.deps.config.REDIS_QUEUE_URL),
    });
    return this.queue;
  }

  async ringTimeout(sessionId: string, delayMs: number): Promise<void> {
    if (!this.enabled) return;
    await this.q()
      .add(
        'ring-timeout',
        { sessionId },
        {
          jobId: ringJobId(sessionId),
          delay: delayMs,
          removeOnComplete: true,
          removeOnFail: 100,
          attempts: 3,
          backoff: { type: 'exponential', delay: 2_000 },
        },
      )
      .catch((err: unknown) => {
        this.deps.logger.warn({ err, sessionId }, 'ring timeout not scheduled (sweep will end it)');
      });
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.enabled) return;
    await this.q()
      .remove(ringJobId(sessionId))
      .catch((err: unknown) => {
        this.deps.logger.warn({ err, sessionId }, 'ring timeout not removed');
      });
  }

  async close(): Promise<void> {
    await this.queue?.close();
  }
}
