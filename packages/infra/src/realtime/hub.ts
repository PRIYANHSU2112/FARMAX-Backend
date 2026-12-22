import type { Logger } from '@farmx/common/logger';
import type { Redis } from 'ioredis';

import { CloseCode } from './protocol.js';
import type { RealtimeClient } from './connection.js';

/** One fan-out message on the Redis channel (all replicas receive it). */
export interface HubMessage {
  /**
   * Push to a room; close every socket of a user (`kick`); or make every socket of a user leave the
   * rooms in `data` (`leave`: access lost, e.g. a consult went to another vet).
   */
  kind: 'push' | 'kick' | 'leave';
  room: string;
  event?: string;
  data?: unknown;
  /** Deliver only to connections carrying at least one of these tags (e.g. `agent`). */
  audience?: string[];
  /** Skip this connection (no echo of a sender's own typing frame). */
  except?: string;
  closeCode?: number;
  reason?: string;
}

export interface PublishOptions {
  audience?: string[];
  except?: string;
}

/**
 * How messages reach every replica:
 *  - `pubsub` (default): one Redis pub/sub channel (support-service);
 *  - `streams`: one Redis Stream (XADD, trimmed with MAXLEN ~), each replica runs an XREAD BLOCK
 *    loop from the newest id it has seen (vet-service, fed by its transactional outbox relay);
 *  - `local`: this process only (tests, single-process dev).
 */
export type HubTransport = 'pubsub' | 'streams' | 'local';

/**
 * Cross-replica rooms over ONE Redis channel (pub/sub or a stream, see HubTransport). Each replica holds an index
 * room → connections and delivers what it owns. Delivery is best effort by design: every
 * realtime event also lives in Postgres, and clients resync on (re)connect (`afterSeq`).
 * Publish only AFTER the database transaction commits.
 */
export class RealtimeHub {
  private readonly rooms = new Map<string, Set<RealtimeClient>>();
  private subscriber: Redis | undefined;
  private subscribing: Promise<void> | undefined;
  private reading = false;

  constructor(
    private readonly deps: {
      redis: () => Redis;
      channel: string;
      logger: Logger;
      transport?: HubTransport;
      /** `streams` only: approximate stream length kept (MAXLEN ~). Default 10 000. */
      streamMaxLen?: number;
    },
  ) {}

  private get transport(): HubTransport {
    return this.deps.transport ?? 'pubsub';
  }

  /** Fire-and-forget; never throws. */
  publish(room: string, event: string, data: unknown, options: PublishOptions = {}): void {
    this.send({ kind: 'push', room, event, data, ...options });
  }

  /**
   * Awaitable publish for an outbox relay: resolves once Redis accepted the message and REJECTS on
   * failure, so the relay can retry the row (at-least-once). `local` dispatches in-process.
   */
  async deliver(
    room: string,
    event: string,
    data: unknown,
    options: PublishOptions = {},
  ): Promise<void> {
    await this.deliverMessage({ kind: 'push', room, event, data, ...options });
  }

  /**
   * Awaitable `leave` for the outbox relay: every socket of the user, on every replica, leaves these
   * rooms (legacy and Socket.IO alike). Their next subscribe re-checks access.
   */
  async deliverLeave(userId: string, rooms: readonly string[]): Promise<void> {
    await this.deliverMessage({ kind: 'leave', room: `user:${userId}`, data: [...rooms] });
  }

  private async deliverMessage(message: HubMessage): Promise<void> {
    if (this.transport === 'local') {
      this.dispatch(message);
      return;
    }
    const raw = JSON.stringify(message);
    if (this.transport === 'streams')
      await this.deps
        .redis()
        .xadd(
          this.deps.channel,
          'MAXLEN',
          '~',
          String(this.deps.streamMaxLen ?? 10_000),
          '*',
          'm',
          raw,
        );
    else await this.deps.redis().publish(this.deps.channel, raw);
  }

  /** Closes every socket of a user on every replica (logout, suspension, account deletion). */
  kickUser(userId: string, reason: string, closeCode: number = CloseCode.UNAUTHORIZED): void {
    this.send({ kind: 'kick', room: `user:${userId}`, reason, closeCode });
  }

  /** Resolves once this replica listens on the channel (awaited before accepting sockets). */
  ready(): Promise<void> {
    if (this.transport === 'local') return Promise.resolve();
    if (this.transport === 'streams') {
      this.subscribing ??= this.startStreamReader().catch((err: unknown) => {
        this.subscribing = undefined;
        throw err;
      });
      return this.subscribing;
    }
    this.subscribing ??= (async () => {
      const subscriber = this.deps.redis().duplicate();
      this.subscriber = subscriber;
      subscriber.on('message', (_channel: string, raw: string) => {
        try {
          this.dispatch(JSON.parse(raw) as HubMessage);
        } catch (err) {
          this.deps.logger.warn({ err }, 'bad realtime message');
        }
      });
      await subscriber.subscribe(this.deps.channel);
    })().catch((err: unknown) => {
      this.subscribing = undefined;
      throw err;
    });
    return this.subscribing;
  }

  /** Local delivery (exported for tests). */
  dispatch(message: HubMessage): void {
    const members = this.rooms.get(message.room);
    if (members === undefined) return;
    for (const conn of [...members]) {
      if (message.kind === 'kick') {
        conn.close(message.closeCode ?? CloseCode.UNAUTHORIZED, message.reason ?? '');
        continue;
      }
      if (message.kind === 'leave') {
        for (const room of message.data as string[]) conn.leave(room);
        continue;
      }
      if (message.except === conn.id) continue;
      if (message.audience !== undefined && !message.audience.some((t) => conn.hasTag(t))) continue;
      conn.push(message.event ?? 'event', message.data, message.room);
    }
  }

  /** Room index maintenance (called by the connection). */
  add(conn: RealtimeClient, room: string): void {
    let set = this.rooms.get(room);
    if (set === undefined) this.rooms.set(room, (set = new Set()));
    set.add(conn);
  }

  remove(conn: RealtimeClient, room: string): void {
    const set = this.rooms.get(room);
    if (set === undefined) return;
    set.delete(conn);
    if (set.size === 0) this.rooms.delete(room);
  }

  /** Local connections in a room (for presence lists). */
  localMembers(room: string): readonly RealtimeClient[] {
    return [...(this.rooms.get(room) ?? [])];
  }

  async close(): Promise<void> {
    this.reading = false;
    if (this.transport === 'streams') this.subscriber?.disconnect();
    else await this.subscriber?.quit().catch(() => undefined);
    this.subscriber = undefined;
    this.subscribing = undefined;
  }

  /**
   * Streams reader: starts after the newest entry (no replay of old pushes: clients resync from
   * Postgres), then XREAD BLOCK in a loop on a dedicated connection. Errors back off 1 s.
   */
  private async startStreamReader(): Promise<void> {
    // XREAD BLOCK 5 s must outlive the cache client's 2 s command timeout; 10 s still catches a
    // half-open connection.
    const reader = this.deps.redis().duplicate({ commandTimeout: 10_000 });
    this.subscriber = reader;
    const newest = (await reader.xrevrange(this.deps.channel, '+', '-', 'COUNT', 1)) as [
      string,
      string[],
    ][];
    let lastId = newest[0]?.[0] ?? '0-0';
    this.reading = true;
    void (async () => {
      while (this.reading) {
        try {
          const res = await reader.xread('BLOCK', 5000, 'STREAMS', this.deps.channel, lastId);
          for (const [, entries] of res ?? [])
            for (const [id, fields] of entries) {
              lastId = id;
              const raw = fields[fields.indexOf('m') + 1];
              if (raw === undefined) continue;
              try {
                this.dispatch(JSON.parse(raw) as HubMessage);
              } catch (err) {
                this.deps.logger.warn({ err }, 'bad realtime stream entry');
              }
            }
        } catch (err) {
          if (this.stopped()) return;
          this.deps.logger.warn({ err }, 'realtime stream read failed; retrying');
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    })();
  }

  /** Read through a method: the loop condition narrows the field, a close() can flip it. */
  private stopped(): boolean {
    return !this.reading;
  }

  private send(message: HubMessage): void {
    if (this.transport === 'local') {
      this.dispatch(message);
      return;
    }
    if (this.transport === 'streams') {
      this.deps
        .redis()
        .xadd(
          this.deps.channel,
          'MAXLEN',
          '~',
          String(this.deps.streamMaxLen ?? 10_000),
          '*',
          'm',
          JSON.stringify(message),
        )
        .catch((err: unknown) => {
          this.deps.logger.warn({ err, room: message.room }, 'realtime stream publish failed');
        });
      return;
    }
    this.deps
      .redis()
      .publish(this.deps.channel, JSON.stringify(message))
      .catch((err: unknown) => {
        this.deps.logger.warn({ err, room: message.room }, 'realtime publish failed');
      });
  }
}
