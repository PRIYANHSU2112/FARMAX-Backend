import type { Server as HttpServer } from 'node:http';

import { AppError, ErrorCode } from '@farmx/common/errors';
import { Server, type Socket } from 'socket.io';

import { hitRateLimit } from '../redis/rate-limit.js';
import { type RealtimeClient, userRoom } from './connection.js';
import { CloseCode } from './protocol.js';
import {
  CONN_COUNT_TTL_SECONDS,
  DEFAULT_LIMITS,
  type FrameHandler,
  type RealtimeLimits,
  type RealtimeServerOptions,
} from './server.js';
import type { RealtimePrincipal } from './tokens.js';

/** Every ack: `{ok: true, data}` or `{ok: false, error: {code, message, details?}}`. */
export type RealtimeAck =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: string; message: string; details?: unknown } };

/** Optional measurements (the service plugs in its metrics). */
export interface SocketIoHooks {
  /** One handled event: its type, time to ack and whether it succeeded. */
  onEvent?: (type: string, ms: number, ok: boolean) => void;
}

const fail = (code: string, message: string, details?: unknown): RealtimeAck => ({
  ok: false,
  error: { code, message, ...(details === undefined ? {} : { details }) },
});

/** Socket.IO `connect_error`: `err.message` + `err.data.code` reach the client. */
const refuse = (code: string, message: string): Error =>
  Object.assign(new Error(message), { data: { code } });

/** Packets waiting in engine.io's write buffer above which a slow client is dropped. */
const MAX_QUEUED_PACKETS = 1_000;

/** One Socket.IO socket as a hub member (the hub keeps the room index, not Socket.IO). */
class SocketIoClient implements RealtimeClient {
  readonly rooms = new Set<string>();
  strikes = 0;

  constructor(
    readonly socket: Socket,
    readonly principal: RealtimePrincipal,
    private readonly opts: Pick<RealtimeServerOptions<RealtimeClient>, 'hub'> & {
      maxRooms: number;
    },
  ) {}

  get id(): string {
    return this.socket.id;
  }

  hasTag(tag: string): boolean {
    return this.principal.tags.includes(tag);
  }

  join(room: string): boolean {
    if (this.rooms.has(room)) return true;
    if (this.rooms.size >= this.opts.maxRooms) return false;
    this.rooms.add(room);
    this.opts.hub.add(this, room);
    return true;
  }

  leave(room: string): void {
    if (this.rooms.delete(room)) this.opts.hub.remove(this, room);
  }

  push(type: string, data: unknown): void {
    if (!this.socket.connected) return;
    if (queued(this.socket) > MAX_QUEUED_PACKETS) {
      this.close(CloseCode.TRY_AGAIN, 'slow consumer'); // it resyncs on reconnect
      return;
    }
    this.socket.emit(type, data);
  }

  /** Revoked / forbidden sockets hear why first (`session.revoked`); others just reconnect. */
  close(code: number = CloseCode.NORMAL, reason = ''): void {
    if (!this.socket.connected) return;
    if (code === CloseCode.UNAUTHORIZED || code === CloseCode.FORBIDDEN)
      this.socket.emit('session.revoked', { code, reason: reason.slice(0, 120) });
    this.socket.disconnect(true);
  }
}

const queued = (socket: Socket): number =>
  (socket.conn as unknown as { writeBuffer?: unknown[] }).writeBuffer?.length ?? 0;

/**
 * The Socket.IO transport of the realtime layer (D-81). Same contract as `RealtimeServer`
 * (single-use connect token, Origin allowlist, per-user socket cap and event rate limit, periodic
 * session re-validation, shared handler registry) and the SAME hub: rooms and cross-replica fan-out
 * stay in `RealtimeHub` (one Redis stream serves the raw WebSocket and Socket.IO clients alike).
 *  - Transport `websocket` only (no long-polling → no sticky sessions); no per-message deflate.
 *  - The token is `handshake.auth.token`; a client passes `auth` as a function so every reconnect
 *    fetches a fresh one.
 *  - Connection-state recovery is OFF: its replay cannot be filtered by room access. Clients
 *    resync from Postgres (`sync`, `afterSeq`) after any gap.
 *  - Acks: `{ok, data}` / `{ok: false, error}`; an event without an ack callback is fire-and-forget.
 */
export class SocketIoRealtimeServer {
  private readonly limits: RealtimeLimits;
  private readonly clients = new Set<SocketIoClient>();
  private io: Server | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private revalidation: NodeJS.Timeout | undefined;
  private closing = false;

  constructor(
    private readonly opts: RealtimeServerOptions<RealtimeClient> & { hooks?: SocketIoHooks },
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...opts.limits };
  }

  get size(): number {
    return this.clients.size;
  }

  /** Attaches to the HTTP server. Upgrades on other paths are left to other listeners. */
  attach(server: HttpServer): void {
    const io = new Server(server, {
      path: this.opts.path,
      transports: ['websocket'],
      serveClient: false,
      maxHttpBufferSize: this.limits.maxPayloadBytes,
      perMessageDeflate: false,
      httpCompression: false,
      pingInterval: this.limits.heartbeatMs,
      pingTimeout: 20_000,
      connectTimeout: 10_000,
      destroyUpgrade: false,
      allowRequest: (req, done) => {
        const origin = req.headers.origin;
        done(null, origin === undefined || this.originAllowed(origin));
      },
    });
    io.use((socket, next) => {
      this.authenticate(socket).then(
        () => {
          next();
        },
        (err: unknown) => {
          next(
            err instanceof Error ? err : refuse(ErrorCode.INTERNAL_ERROR, 'Something went wrong'),
          );
        },
      );
    });
    io.on('connection', (socket) => {
      this.onConnection(socket);
    });
    this.io = io;
    this.heartbeat = setInterval(() => {
      this.refreshCounts();
    }, this.limits.heartbeatMs);
    this.heartbeat.unref();
    if (this.opts.revalidate !== undefined) {
      this.revalidation = setInterval(() => {
        void this.revalidateAll();
      }, this.limits.revalidateMs);
      this.revalidation.unref();
    }
  }

  /** Stops accepting and drops every socket (clients reconnect elsewhere). The HTTP server stays. */
  close(): Promise<void> {
    this.closing = true;
    clearInterval(this.heartbeat);
    clearInterval(this.revalidation);
    for (const client of this.clients) client.close(CloseCode.GOING_AWAY, 'server shutting down');
    this.io?.engine.close();
    return Promise.resolve();
  }

  private async authenticate(socket: Socket): Promise<void> {
    if (this.closing) throw refuse(ErrorCode.SERVICE_UNAVAILABLE, 'Server is shutting down');
    const auth = socket.handshake.auth as { token?: unknown } | undefined;
    const token = typeof auth?.token === 'string' ? auth.token : '';
    const principal = await this.opts.tokens.consume(token).catch(() => null);
    if (principal === null) throw refuse(ErrorCode.UNAUTHORIZED, 'Unauthorized');
    const counted = await this.countConnection(principal.userId, 1);
    if (counted > this.limits.maxConnectionsPerUser) {
      await this.countConnection(principal.userId, -1);
      throw refuse(ErrorCode.RATE_LIMITED, 'Too many open connections');
    }
    try {
      await this.opts.hub.ready();
    } catch (err) {
      await this.countConnection(principal.userId, -1);
      throw err;
    }
    (socket.data as { principal?: RealtimePrincipal }).principal = principal;
  }

  private onConnection(socket: Socket): void {
    const principal = (socket.data as { principal: RealtimePrincipal }).principal;
    const client = new SocketIoClient(socket, principal, {
      hub: this.opts.hub,
      maxRooms: this.limits.maxRoomsPerConnection,
    });
    this.clients.add(client);
    client.join(userRoom(principal.userId));
    for (const [type, handler] of Object.entries(this.opts.handlers))
      socket.on(type, (data: unknown, ack: unknown) => {
        void this.onEvent(client, type, handler, data, ack);
      });
    socket.onAny((type: string, ...args: unknown[]) => {
      if (type in this.opts.handlers) return;
      const ack = args.at(-1);
      if (typeof ack === 'function')
        (ack as (a: RealtimeAck) => void)(fail(ErrorCode.BAD_REQUEST, `Unknown event "${type}"`));
    });
    socket.on('disconnect', () => {
      this.clients.delete(client);
      for (const room of [...client.rooms]) client.leave(room);
      void this.countConnection(principal.userId, -1);
      this.safe(() => this.opts.onDisconnect?.(client));
    });
    socket.emit('ready', { connectionId: client.id, heartbeatMs: this.limits.heartbeatMs });
    this.safe(() => this.opts.onConnect?.(client));
  }

  private async onEvent(
    client: SocketIoClient,
    type: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- registry payloads vary
    handler: FrameHandler<any, RealtimeClient>,
    payload: unknown,
    ackArg: unknown,
  ): Promise<void> {
    // `emit(type, ack)` without data puts the callback first.
    const ack =
      typeof ackArg === 'function'
        ? (ackArg as (a: RealtimeAck) => void)
        : typeof payload === 'function'
          ? (payload as (a: RealtimeAck) => void)
          : undefined;
    const data = typeof payload === 'function' ? undefined : payload;
    const started = performance.now();
    const done = (reply: RealtimeAck) => {
      this.safe(() => this.opts.hooks?.onEvent?.(type, performance.now() - started, reply.ok));
      ack?.(reply);
    };
    if (!(await this.withinRate(client))) {
      done(fail(ErrorCode.RATE_LIMITED, 'Too many messages; slow down'));
      return;
    }
    try {
      const parsed: unknown = handler.parse === undefined ? data : handler.parse(data);
      done({ ok: true, data: (await handler.handle(client, parsed)) ?? null });
    } catch (err) {
      if (err instanceof AppError) {
        done(fail(err.code, err.message, err.details ?? undefined));
        return;
      }
      this.opts.logger.error({ err, type, socketId: client.id }, 'socket.io handler failed');
      done(fail(ErrorCode.INTERNAL_ERROR, 'Something went wrong'));
    }
  }

  /** Shared fixed window per user (both transports). Redis down → allow. */
  private async withinRate(client: SocketIoClient): Promise<boolean> {
    try {
      const result = await hitRateLimit(
        this.opts.redis(),
        this.opts.keys.rateLimit(client.principal.userId),
        this.limits.framesPerWindow,
        this.limits.windowSeconds,
      );
      if (result.allowed) return true;
    } catch {
      return true;
    }
    client.strikes += 1;
    if (client.strikes >= this.limits.maxStrikes)
      client.close(CloseCode.RATE_LIMITED, 'rate limit exceeded');
    return false;
  }

  /** Keeps the per-user socket counters alive while this replica holds the sockets. */
  private refreshCounts(): void {
    const users = new Set([...this.clients].map((c) => c.principal.userId));
    if (users.size === 0) return;
    const pipeline = this.opts.redis().pipeline();
    for (const userId of users)
      pipeline.expire(this.opts.keys.connections(userId), CONN_COUNT_TTL_SECONDS);
    pipeline.exec().catch(() => undefined);
  }

  private async revalidateAll(): Promise<void> {
    const check = this.opts.revalidate;
    if (check === undefined) return;
    for (const client of [...this.clients]) {
      const valid = await check(client.principal).catch(() => true); // store down → keep it
      if (!valid) client.close(CloseCode.UNAUTHORIZED, 'session ended');
    }
  }

  /** INCRBY on the per-user counter shared with the raw WebSocket server; Redis down → 0. */
  private async countConnection(userId: string, delta: 1 | -1): Promise<number> {
    try {
      const key = this.opts.keys.connections(userId);
      const [[, count] = [null, 0]] = ((await this.opts
        .redis()
        .multi()
        .incrby(key, delta)
        .expire(key, CONN_COUNT_TTL_SECONDS)
        .exec()) ?? []) as [unknown, number][];
      if (count < 0) await this.opts.redis().set(key, '0', 'EX', CONN_COUNT_TTL_SECONDS);
      return count;
    } catch {
      return 0;
    }
  }

  private originAllowed(origin: string): boolean {
    const list = this.opts.allowedOrigins;
    return list.includes('*') || list.includes(origin);
  }

  private safe(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.opts.logger.warn({ err }, 'realtime hook failed');
    }
  }
}
