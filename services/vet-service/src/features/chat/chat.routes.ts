import { UnauthorizedError } from '@farmx/common/errors';
import { ok } from '@farmx/common/response';
import { type RouteDocs, routeDocs } from '@farmx/common/server';
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  doctorRead,
  doctorWrite,
  farmerRead,
  farmerWrite,
  rateLimit,
} from '../../middleware/guards.js';
import { chatDocs as D } from './chat.docs.js';
import type { ChatRole, ChatViewer, HistoryQuery, SendInput } from './chat.types.js';
import * as V from './chat.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('chatService');

const viewer = (req: FastifyRequest, role: ChatRole): ChatViewer => {
  if (req.user === null) throw new UnauthorizedError();
  return { userId: req.user.id, role };
};

interface Id {
  Params: { id: string };
}

/** The shared conversation routes (farmer `/vet/…`, doctor `/vet/doctor/…`). */
const conversationRoutes = (
  app: FastifyInstance,
  role: ChatRole,
  read: typeof farmerRead,
  write: typeof farmerWrite,
  docs: Record<
    'header' | 'history' | 'send' | 'receipt' | 'sync' | 'token' | 'syncAll' | 'realtimeToken',
    RouteDocs
  >,
) => {
  app.get<Id>(
    '/conversations/:id',
    { schema: { ...V.idSchema, ...routeDocs(docs.header) }, preHandler: read },
    async (req) => ok(await svc(req).header(viewer(req, role), req.params.id)),
  );
  app.get<Id & { Querystring: HistoryQuery }>(
    '/conversations/:id/messages',
    { schema: { ...V.historySchema, ...routeDocs(docs.history) }, preHandler: read },
    async (req) => ok(await svc(req).history(viewer(req, role), req.params.id, req.query)),
  );
  app.post<Id & { Body: SendInput }>(
    '/conversations/:id/messages',
    { schema: { ...V.sendSchema, ...routeDocs(docs.send) }, preHandler: write },
    async (req) => ok(await svc(req).send(viewer(req, role), req.params.id, req.body)),
  );
  app.post<Id & { Body: { type: 'DELIVERED' | 'READ'; seq: number } }>(
    '/conversations/:id/receipts',
    { schema: { ...V.receiptSchema, ...routeDocs(docs.receipt) }, preHandler: write },
    async (req) =>
      ok(await svc(req).receipt(viewer(req, role), req.params.id, req.body.type, req.body.seq)),
  );
  app.get<{ Querystring: { cursor?: string; limit: number } }>(
    role === 'FARMER' ? '/me/chat/sync' : '/chat/sync',
    { schema: { ...V.syncSchema, ...routeDocs(docs.sync) }, preHandler: read },
    async (req) => ok(await svc(req).sync(viewer(req, role), req.query.cursor, req.query.limit)),
  );
  app.post(
    '/chat/connect-token',
    {
      schema: routeDocs(docs.token),
      preHandler: [...read, rateLimit(`chat-token-${role}`, 20, 60)],
    },
    async (req) => {
      if (req.user === null) throw new UnauthorizedError();
      return ok(await req.diScope.resolve('chatSocket').issueToken(req.user, role));
    },
  );
  // D-81 realtime v2 (Socket.IO): token + catch-up after any gap.
  app.post(
    '/realtime/token',
    {
      schema: routeDocs(docs.realtimeToken),
      preHandler: [...read, rateLimit(`realtime-token-${role}`, 20, 60)],
    },
    async (req) => {
      if (req.user === null) throw new UnauthorizedError();
      return ok(await req.diScope.resolve('chatSocket').issueToken(req.user, role, 'socket.io'));
    },
  );
  app.get<{ Querystring: { since?: Date } }>(
    role === 'FARMER' ? '/me/sync' : '/sync',
    { schema: { ...V.syncAllSchema, ...routeDocs(docs.syncAll) }, preHandler: read },
    async (req) => ok(await svc(req).syncAll(viewer(req, role), req.query.since ?? null)),
  );
};

/** Farmer app `/vet`: chat list, conversations, socket token + the WebSocket (`/vet/chat/ws`). */
export const chatRoutes: FastifyPluginAsync = async (app) => {
  const socket = app.diContainer.resolve('chatSocket');
  // The socket shares the HTTP server: it starts with the app and closes before it.
  app.addHook('onReady', async () => {
    await app.diContainer
      .resolve('realtimeHub')
      .ready()
      .catch((err: unknown) => {
        app.log.warn({ err }, 'realtime hub not ready yet; it retries on the first connection');
      });
    socket.start(app.server);
  });
  app.addHook('onClose', async () => {
    await socket.stop();
  });

  app.get('/me/doctors', { schema: routeDocs(D.doctors), preHandler: farmerRead }, async (req) =>
    ok(await svc(req).conversations(viewer(req, 'FARMER'))),
  );
  app.post<{ Body: { farmId: string; vetId: string } }>(
    '/conversations',
    { schema: { ...V.startSchema, ...routeDocs(D.start) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).start(viewer(req, 'FARMER'), req.body.farmId, req.body.vetId)),
  );
  conversationRoutes(app, 'FARMER', farmerRead, farmerWrite, D);
  app.get('/chat/ws', { schema: routeDocs(D.socket) }, async (_req, reply) =>
    reply
      .status(426)
      .header('upgrade', 'websocket')
      .send({
        success: false,
        error: { code: 'BAD_REQUEST', message: 'Use a WebSocket upgrade with ?token=' },
      }),
  );
};

/** Doctor panel `/vet/doctor`: my chats. */
export const chatDoctorRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/conversations',
    { schema: routeDocs(D.dConversations), preHandler: doctorRead },
    async (req) => ok(await svc(req).conversations(viewer(req, 'VET'))),
  );
  conversationRoutes(app, 'VET', doctorRead, doctorWrite, {
    header: D.dHeader,
    history: D.dHistory,
    send: D.dSend,
    receipt: D.dReceipt,
    sync: D.dSync,
    token: D.dToken,
    syncAll: D.dSyncAll,
    realtimeToken: D.dRealtimeToken,
  });
};
