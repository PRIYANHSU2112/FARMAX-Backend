import type { Logger } from '@farmx/common/logger';
import { Queue } from 'bullmq';

import type { VetConfig } from '../config/index.js';
import { queueConnection } from './jobs.js';

export const PUSH_QUEUE = 'vet-chat-push';
/** Messages arriving within this window collapse into one "N new messages" push. */
export const PUSH_DELAY_MS = 20_000;

/** BullMQ custom job ids may not contain ':' (D-63 #46). */
export const pushJobId = (conversationId: string, userId: string) =>
  `unread_${conversationId}_${userId}`;

/**
 * Offline push scheduling (D-63 #9 / #46): one delayed job per (conversation, user). Adding the
 * same jobId while one is pending is ignored by BullMQ, so a burst of messages collapses into one
 * push. removeOnComplete + removeOnFail free the id at once (a failed job never blocks it). The
 * worker (JobsRuntime) re-checks access + delivery and re-schedules if new messages came meanwhile.
 * With JOBS_ENABLED off (tests) scheduling is a no-op.
 */
export class OfflinePushQueue {
  private queue: Queue | undefined;

  constructor(private readonly deps: { config: Readonly<VetConfig>; logger: Logger }) {}

  async schedule(conversationId: string, userId: string): Promise<void> {
    if (!this.deps.config.JOBS_ENABLED) return;
    this.queue ??= new Queue(PUSH_QUEUE, {
      connection: queueConnection(this.deps.config.REDIS_QUEUE_URL),
    });
    await this.queue.add(
      'unread',
      { conversationId, userId },
      {
        jobId: pushJobId(conversationId, userId),
        delay: PUSH_DELAY_MS,
        removeOnComplete: true,
        removeOnFail: true,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5_000 },
      },
    );
  }

  async close(): Promise<void> {
    await this.queue?.close();
  }
}
