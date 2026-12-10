import { UnauthorizedError } from '@farmx/common/errors';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { assistantRead, assistantSend, clientIp, userIdOf } from '../../middleware/guards.js';
import { ASSISTANT_DOCS as D } from './assistant.docs.js';
import type { SendInput } from './assistant.service.js';
import type { TurnCaller } from './assistant.tools.js';
import * as V from './assistant.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('assistantService');

/** The tools act as this user: their own token goes to order-service. */
const callerOf = (req: FastifyRequest): TurnCaller => {
  const auth = req.headers.authorization;
  if (auth === undefined) throw new UnauthorizedError();
  return { userId: userIdOf(req), auth, clientIp: clientIp(req) };
};

/** `/assistant` (gateway `/v1/assistant`): the customer app's farmer assistant (D-70). */
export const assistantRoutes: FastifyPluginAsync = async (app) => {
  const send = assistantSend(app.diContainer.resolve('config').ASSISTANT_DAILY_LIMIT);

  app.post<{ Body: SendInput }>(
    '/messages',
    { schema: { ...V.sendSchema, ...routeDocs(D.send) }, preHandler: send },
    async (req) => ok(await svc(req).send(callerOf(req), req.body)),
  );
  app.get<{ Querystring: { cursor?: string; limit: number } }>(
    '/conversations',
    {
      schema: { ...V.conversationsSchema, ...routeDocs(D.conversations) },
      preHandler: assistantRead,
    },
    async (req) => paginated(await svc(req).conversations(userIdOf(req), req.query)),
  );
  app.get<{ Params: { id: string }; Querystring: { cursor?: number; limit: number } }>(
    '/conversations/:id/messages',
    { schema: { ...V.messagesSchema, ...routeDocs(D.messages) }, preHandler: assistantRead },
    async (req) => paginated(await svc(req).messages(userIdOf(req), req.params.id, req.query)),
  );
  app.delete<{ Params: { id: string } }>(
    '/conversations/:id',
    {
      schema: { ...V.conversationIdSchema, ...routeDocs(D.deleteConversation) },
      preHandler: assistantRead,
    },
    async (req) => ok(await svc(req).deleteConversation(userIdOf(req), req.params.id)),
  );
};
