import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { type Audience, audRead, audWrite, callerOf } from '../../middleware/guards.js';
import { exceptionsDocs } from './exceptions.docs.js';
import { ackBody, exceptionParams, exceptionsQuery, resolveBody } from './exceptions.validation.js';

const KEY = 'logistics.exceptions_manage';

interface ListQuery {
  warehouseId?: string;
  status?: string;
  type?: string;
  severity?: string;
  tripId?: string;
  cursor?: string;
  limit: number;
}

/** Exceptions queue on both panels (same handlers). */
export const exceptionsRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = exceptionsDocs(aud);
    const service = () => app.diContainer.resolve('exceptionsService');
    app.get<{ Querystring: ListQuery }>(
      '/exceptions',
      { schema: { ...exceptionsQuery, ...routeDocs(D.list) }, preHandler: audRead(aud, KEY) },
      async (req) => paginated(await service().list(callerOf(req), req.query)),
    );
    app.get<{ Params: { id: string } }>(
      '/exceptions/:id',
      { schema: { ...exceptionParams, ...routeDocs(D.detail) }, preHandler: audRead(aud, KEY) },
      async (req) => ok(await service().detail(callerOf(req), req.params.id)),
    );
    app.post<{ Params: { id: string }; Body: { expectedVersion: number } }>(
      '/exceptions/:id/acknowledge',
      { schema: { ...ackBody, ...routeDocs(D.ack) }, preHandler: audWrite(aud, KEY) },
      async (req) =>
        ok(await service().acknowledge(callerOf(req), req.params.id, req.body.expectedVersion)),
    );
    app.post<{ Params: { id: string }; Body: { resolution: string; expectedVersion: number } }>(
      '/exceptions/:id/resolve',
      { schema: { ...resolveBody, ...routeDocs(D.resolve) }, preHandler: audWrite(aud, KEY) },
      async (req) => ok(await service().resolve(callerOf(req), req.params.id, req.body)),
    );
  };
