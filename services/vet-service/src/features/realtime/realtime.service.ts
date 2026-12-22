import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import type { RealtimeHub } from '@farmx/infra/realtime';

import type { OfflinePushQueue } from '../../adapters/offline-push.js';
import type { RealtimeRepository } from './realtime.repository.js';
import type { VetMetrics } from '../../adapters/metrics.js';

/** One server push: a room, an event name and its data (ids + display fields only). */
export interface Push {
  room: string;
  event: string;
  data: unknown;
  audience?: string[];
  except?: string;
}

/** Room names (one place). */
export const rooms = {
  conversation: (id: string) => `conv:${id}`,
  consultation: (id: string) => `consult:${id}`,
  user: (userId: string) => `user:${userId}`,
  vetQueue: () => 'vet-queue',
};

/** Reserved outbox event: the user's sockets leave `rooms` on every replica (never sent to clients). */
const LEAVE_EVENT = 'room.leave';

/** The user lost access (a consult went back to the queue or to another vet): leave its rooms. */
export const leavePush = (userId: string, leave: readonly string[]): Push => ({
  room: rooms.user(userId),
  event: LEAVE_EVENT,
  data: { userId, rooms: [...leave] },
});

const BATCH = 200;
const POLL_MS = 250;

/**
 * Transactional realtime outbox (D-63 #4 / #8). Writers call `push` / `offlinePush` INSIDE their
 * business transaction (nothing is published there); after commit they call `wake()`. The relay
 * claims rows with FOR UPDATE SKIP LOCKED, publishes (Redis Stream XADD via the hub, or the BullMQ
 * offline-push job) and marks them in the same transaction. A crash between publish and mark sends
 * a row twice: delivery is at least once and clients dedupe by (conversationId, seq) and re-sync
 * on a gap (`afterSeq`). A 250 ms poll is the fallback for missed wake-ups (other replicas).
 */
export class RealtimeService {
  private timer: NodeJS.Timeout | undefined;
  private draining = false;
  private again = false;

  constructor(
    private readonly deps: {
      realtimeRepository: RealtimeRepository;
      runInTransaction: RunInTransaction;
      realtimeHub: RealtimeHub;
      offlinePushQueue: OfflinePushQueue;
      metrics: VetMetrics;
      logger: Logger;
    },
  ) {}

  private get repo() {
    return this.deps.realtimeRepository;
  }

  /** Queue pushes in the caller's transaction (sent after commit). */
  async push(tx: Tx, pushes: readonly Push[]): Promise<void> {
    if (pushes.length === 0) return;
    await this.repo.insert(tx, 'REALTIME', { pushes: pushes as unknown as object[] });
  }

  /** Queue offline-push checks for these users (collapsed per conversation by the job id). */
  async offlinePush(tx: Tx, conversationId: string, userIds: readonly string[]): Promise<void> {
    await this.repo.insertMany(
      tx,
      userIds.map((userId) => ({
        target: 'OFFLINE_PUSH' as const,
        payload: { conversationId, userId },
      })),
    );
  }

  /** Ephemeral push (typing): never stored, best effort. */
  publishNow(push: Push): void {
    this.deps.realtimeHub.publish(push.room, push.event, push.data, {
      ...(push.audience === undefined ? {} : { audience: push.audience }),
      ...(push.except === undefined ? {} : { except: push.except }),
    });
  }

  /** After commit: relay at once (only when the relay runs in this process). */
  wake(): void {
    if (this.timer === undefined) return;
    setImmediate(() => {
      void this.drain();
    });
  }

  start(): void {
    // Only the relay process reports the lag, so replicas do not each count on every scrape.
    this.deps.metrics.onScrape(async () => {
      this.deps.metrics.outboxUnpublished.set(await this.repo.countUnpublished());
    });
    this.timer = setInterval(() => {
      void this.drain();
    }, POLL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.deps.offlinePushQueue.close();
  }

  /** Relays due rows until none are left (tests call it directly). Never throws. */
  async drain(): Promise<number> {
    if (this.draining) {
      this.again = true;
      return 0;
    }
    this.draining = true;
    let sent = 0;
    try {
      do {
        this.again = false;
        let n: number;
        do {
          n = await this.relayBatch();
          sent += n;
        } while (n === BATCH);
      } while (this.requested());
    } catch (err) {
      this.deps.logger.error({ err }, 'realtime relay failed');
    } finally {
      this.draining = false;
    }
    return sent;
  }

  /** A wake-up arrived while draining (read through a method: the loop narrows the field). */
  private requested(): boolean {
    return this.again;
  }

  /** Housekeeping: published rows older than 7 days. */
  purgePublished(days = 7): Promise<number> {
    return this.repo.purge(new Date(Date.now() - days * 86_400_000), 5_000);
  }

  private relayBatch(): Promise<number> {
    return this.deps.runInTransaction(async (tx) => {
      const rows = await this.repo.claim(tx, BATCH);
      const done: string[] = [];
      for (const row of rows) {
        try {
          await this.send(row.target, row.payload);
          done.push(row.id);
        } catch (err) {
          this.deps.logger.warn(
            { err, outboxId: row.id },
            'realtime outbox row failed; will retry',
          );
          await this.repo.markFailed(tx, row.id, row.attempts + 1, String(err));
          if (row.attempts + 1 >= 10)
            this.deps.logger.error({ outboxId: row.id }, 'realtime outbox row keeps failing');
        }
      }
      if (done.length > 0) await this.repo.markPublished(tx, done);
      return rows.length;
    });
  }

  private async send(target: string, payload: unknown): Promise<void> {
    if (target === 'OFFLINE_PUSH') {
      const p = payload as { conversationId: string; userId: string };
      await this.deps.offlinePushQueue.schedule(p.conversationId, p.userId);
      return;
    }
    for (const push of (payload as { pushes: Push[] }).pushes) {
      if (push.event === LEAVE_EVENT) {
        const d = push.data as { userId: string; rooms: string[] };
        await this.deps.realtimeHub.deliverLeave(d.userId, d.rooms);
        continue;
      }
      await this.deps.realtimeHub.deliver(push.room, push.event, push.data, {
        ...(push.audience === undefined ? {} : { audience: push.audience }),
        ...(push.except === undefined ? {} : { except: push.except }),
      });
    }
  }
}
