import { ForbiddenError, ValidationError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import {
  type ConnectTokens,
  type FrameHandler,
  type FrameHandlers,
  type RealtimeClient,
  type RealtimeHub,
  RealtimeServer,
  SocketIoRealtimeServer,
} from '@farmx/infra/realtime';
import { type Redis, authKeys, vetKeys } from '@farmx/infra/redis';
import Joi from 'joi';

import type { VetMetrics } from '../../adapters/metrics.js';
import type { Presence } from '../../adapters/pool.js';
import { type VetConfig, wsOrigins } from '../../config/index.js';
import { ID } from '../../middleware/http.js';
import type { ConsultationsService } from '../consultations/index.js';
import type { RtcService } from '../rtc/index.js';
import { rooms } from '../realtime/index.js';
import type { VetsService } from '../vets/index.js';
import type { ChatService } from './chat.service.js';
import { type ChatViewer, MESSAGES_PAGE } from './chat.types.js';

export const WS_PATH = '/vet/chat/ws';
/** D-81 realtime v2 (both apps): Socket.IO on the same handlers, rooms and hub. */
export const IO_PATH = '/vet/socket.io';
const TYPING_EVERY_MS = 3_000;

/** Joi → frame parser: issues come back as an `error` frame (422 shape). */
const parser =
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- T = the handler's payload
  <T>(schema: Joi.Schema) =>
    (data: unknown): T => {
      const { error, value } = schema.validate(data ?? {}, {
        abortEarly: false,
        stripUnknown: true,
      }) as {
        error?: Joi.ValidationError;
        value: unknown;
      };
      if (error !== undefined)
        throw new ValidationError(
          error.details.map((d) => ({ path: `data.${d.path.join('.')}`, message: d.message })),
        );
      return value as T;
    };

const viewerOf = (conn: RealtimeClient): ChatViewer => ({
  userId: conn.principal.userId,
  role: conn.hasTag('vet') ? 'VET' : 'FARMER',
});

const SEQ = Joi.number().integer().min(0);
export const CLIENT_MESSAGE_ID = Joi.string().pattern(/^[A-Za-z0-9_.:-]{8,64}$/);

interface Deps {
  config: Readonly<VetConfig>;
  logger: Logger;
  redis: Redis;
  realtimeHub: RealtimeHub;
  chatTokens: ConnectTokens;
  chatService: ChatService;
  consultationsService: ConsultationsService;
  vetsService: VetsService;
  presence: Presence;
  metrics: VetMetrics;
  rtcService: RtcService;
}

type Handler<T = unknown> = FrameHandler<T, RealtimeClient>;

/**
 * The vet chat socket on the shared realtime layer (`@farmx/infra/realtime`): this class decides
 * WHO connects (single-use connect tokens, tags `farmer` / `vet`) and which frames exist; sockets,
 * limits, rooms and fan-out are the shared layer's. Every frame re-checks access.
 *   conv.subscribe {conversationId, afterSeq?} → ack {header, messages (≤ 100 after afterSeq), hasMore}
 *   conv.unsubscribe {conversationId}
 *   message.send {conversationId, clientMessageId, body?, attachments?} → ack {message, replayed}
 *   message.delivered / message.read {conversationId, seq} → ack receipts; room gets `receipt`
 *   typing {conversationId, state} → others get `typing` (1 per 3 s; never stored)
 *   consult.subscribe {consultationId} → `consult.status`, `call.status`
 *   queue.subscribe (vet) → `queue.updated`;  presence.heartbeat (vet) → online for 90 s
 *   rtc.heartbeat {sessionId} → still in the call for 90 s (D-81 P4)
 * Pushes: message.new, receipt, typing, chat.updated (user room), consult.status, call.status,
 * queue.updated. Clients dedupe by (conversationId, seq) and re-sync with afterSeq on a gap.
 */
export class ChatSocket {
  /** The legacy raw WebSocket (`VET_LEGACY_WS_ENABLED`). */
  readonly server: RealtimeServer;
  /** Socket.IO (`VET_SOCKET_ENABLED`): same handlers, rooms and hub. */
  readonly io: SocketIoRealtimeServer;
  private readonly typingAt = new Map<string, number>();

  constructor(private readonly deps: Deps) {
    const common = {
      logger: deps.logger,
      redis: () => deps.redis,
      hub: deps.realtimeHub,
      tokens: deps.chatTokens,
      handlers: this.handlers(),
      allowedOrigins: wsOrigins(deps.config),
      keys: { connections: vetKeys.wsConnections, rateLimit: vetKeys.wsRate },
      revalidate: (p: { sessionId: string; userId: string; tags: string[] }) =>
        this.stillValid(p.sessionId, p.userId, p.tags.includes('vet')),
      onDisconnect: (conn: RealtimeClient) => {
        for (const key of this.typingAt.keys())
          if (key.startsWith(`${conn.id}:`)) this.typingAt.delete(key);
      },
    };
    this.server = new RealtimeServer({ ...common, path: WS_PATH });
    this.io = new SocketIoRealtimeServer({
      ...common,
      path: IO_PATH,
      hooks: {
        onEvent: (type, ms, okay) => {
          deps.metrics.socketEvents.inc({ type, result: okay ? 'ok' : 'error' });
          deps.metrics.ackSeconds.observe({ type }, ms / 1000);
        },
      },
    });
    deps.metrics.onScrape(() => {
      deps.metrics.socketConnections.set({ transport: 'socket.io' }, this.io.size);
      deps.metrics.socketConnections.set({ transport: 'ws' }, this.server.size);
      deps.metrics.legacyConnections.set(this.server.size);
      return Promise.resolve();
    });
  }

  /**
   * Single-use 60 s token: `GET /v1/vet/chat/ws?token=` (legacy) or Socket.IO `auth.token` on
   * `/v1/vet/socket.io`. Both transports accept either token.
   */
  async issueToken(
    user: { id: string; userType: string; sessionId: string },
    role: 'FARMER' | 'VET',
    transport: 'ws' | 'socket.io' = 'ws',
  ) {
    if (role === 'VET') await this.deps.vetsService.vetOfUser(user.id);
    const { token, expiresIn } = await this.deps.chatTokens.issue({
      userId: user.id,
      userType: user.userType,
      sessionId: user.sessionId,
      // D-81: VET app accounts get vet-app pushes; INTERNAL web vets stay on the ADMIN app.
      app: role === 'FARMER' ? 'CUSTOMER' : user.userType === 'VET' ? 'VET' : 'ADMIN',
      tags: [role === 'VET' ? 'vet' : 'farmer'],
    });
    return transport === 'ws'
      ? { token, expiresIn, path: `/v1${WS_PATH}?token=${token}` }
      : { token, expiresIn, path: `/v1${IO_PATH}` };
  }

  start(httpServer: Parameters<RealtimeServer['attach']>[0]): void {
    if (this.deps.config.VET_LEGACY_WS_ENABLED) this.server.attach(httpServer);
    if (this.deps.config.VET_SOCKET_ENABLED) this.io.attach(httpServer);
  }

  async stop(): Promise<void> {
    await Promise.all([this.server.close(), this.io.close()]);
  }

  /** Session revoked (logout, deletion) or a vet unlinked from the profile → close the socket. */
  private async stillValid(sessionId: string, userId: string, vet: boolean): Promise<boolean> {
    if ((await this.deps.redis.exists(authKeys.revokedSid(sessionId))) > 0) return false;
    if (!vet) return true;
    return this.deps.vetsService.vetOfUser(userId).then(
      () => true,
      () => false,
    );
  }

  private handlers(): FrameHandlers<RealtimeClient> {
    const chat = () => this.deps.chatService;

    const subscribe: Handler<{ conversationId: string; afterSeq?: number }> = {
      parse: parser(Joi.object({ conversationId: ID.required(), afterSeq: SEQ })),
      handle: async (conn, { conversationId, afterSeq }) => {
        const viewer = viewerOf(conn);
        const header = await chat().header(viewer, conversationId);
        if (!conn.join(rooms.conversation(conversationId)))
          throw new ValidationError([
            { path: 'data.conversationId', message: 'too many open conversations on this socket' },
          ]);
        const page =
          afterSeq === undefined
            ? { messages: [], hasMore: false }
            : await chat().history(viewer, conversationId, { afterSeq, limit: MESSAGES_PAGE });
        return { header, messages: page.messages, hasMore: page.hasMore };
      },
    };

    const unsubscribe: Handler<{ conversationId: string }> = {
      parse: parser(Joi.object({ conversationId: ID.required() })),
      handle: (conn, { conversationId }) => {
        conn.leave(rooms.conversation(conversationId));
        return { conversationId };
      },
    };

    const send: Handler<{
      conversationId: string;
      clientMessageId: string;
      body?: string;
      attachments?: string[];
    }> = {
      parse: parser(
        Joi.object({
          conversationId: ID.required(),
          clientMessageId: CLIENT_MESSAGE_ID.required(),
          body: Joi.string().trim().max(4000).allow(''),
          attachments: Joi.array().items(Joi.string().max(2048)).max(5).unique(),
        }),
      ),
      handle: (conn, { conversationId, ...input }) =>
        chat().send(viewerOf(conn), conversationId, input),
    };

    const receipt = (
      type: 'DELIVERED' | 'READ',
    ): Handler<{ conversationId: string; seq: number }> => ({
      parse: parser(Joi.object({ conversationId: ID.required(), seq: SEQ.required() })),
      handle: (conn, { conversationId, seq }) =>
        chat().receipt(viewerOf(conn), conversationId, type, seq),
    });

    const typing: Handler<{ conversationId: string; state: 'start' | 'stop' }> = {
      parse: parser(
        Joi.object({
          conversationId: ID.required(),
          state: Joi.string().valid('start', 'stop').default('start'),
        }),
      ),
      handle: async (conn, { conversationId, state }) => {
        if (!conn.rooms.has(rooms.conversation(conversationId)))
          throw new ForbiddenError('Subscribe to the conversation first');
        const key = `${conn.id}:${conversationId}`;
        const last = this.typingAt.get(key) ?? 0;
        if (state === 'start' && Date.now() - last < TYPING_EVERY_MS) return { throttled: true };
        this.typingAt.set(key, Date.now());
        await chat().typing(viewerOf(conn), conversationId, state, conn.id);
        return { throttled: false };
      },
    };

    const consultSubscribe: Handler<{ consultationId: string }> = {
      parse: parser(Joi.object({ consultationId: ID.required() })),
      handle: async (conn, { consultationId }) => {
        const viewer = viewerOf(conn);
        const c =
          viewer.role === 'VET'
            ? await this.deps.consultationsService.visibleToVetUser(viewer.userId, consultationId)
            : await this.deps.consultationsService.visibleToFarmerUser(
                viewer.userId,
                consultationId,
              );
        conn.join(rooms.consultation(consultationId));
        return { consultationId, status: c.status };
      },
    };

    const queueSubscribe: Handler = {
      handle: async (conn) => {
        if (!conn.hasTag('vet')) throw new ForbiddenError();
        await this.deps.vetsService.vetOfUser(conn.principal.userId);
        conn.join(rooms.vetQueue());
        return { room: rooms.vetQueue() };
      },
    };

    const heartbeat: Handler = {
      handle: async (conn) => {
        if (!conn.hasTag('vet')) throw new ForbiddenError();
        const vet = await this.deps.vetsService.vetOfUser(conn.principal.userId);
        if (vet.status !== 'ACTIVE') throw new ForbiddenError('Your profile is not active');
        await this.deps.presence.heartbeat(vet.id);
        return { vetId: vet.id, online: true, expiresInSeconds: 90 };
      },
    };

    /** Catch-up after a reconnect or a seq gap (same answer as GET /vet/doctor/sync). */
    const sync: Handler<{ since?: Date }> = {
      parse: parser(Joi.object({ since: Joi.date().iso() })),
      handle: (conn, { since }) => chat().syncAll(viewerOf(conn), since ?? null),
    };

    /** D-81 P4: still in the call (every 30 s; a silent participant is cleared after 90 s). */
    const rtcHeartbeat: Handler<{ sessionId: string }> = {
      parse: parser(Joi.object({ sessionId: ID.required() })),
      handle: (conn, { sessionId }) =>
        this.deps.rtcService.heartbeat(conn.principal.userId, sessionId),
    };

    return {
      'rtc.heartbeat': rtcHeartbeat,
      sync,
      'conv.subscribe': subscribe,
      'conv.unsubscribe': unsubscribe,
      'message.send': send,
      'message.delivered': receipt('DELIVERED'),
      'message.read': receipt('READ'),
      typing,
      'consult.subscribe': consultSubscribe,
      'queue.subscribe': queueSubscribe,
      'presence.heartbeat': heartbeat,
    };
  }
}
