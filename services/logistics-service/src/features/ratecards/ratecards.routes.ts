import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { callerOf, globalRead, globalWrite } from '../../middleware/guards.js';
import { rateCardsDocs as D } from './ratecards.docs.js';
import type { RateCardInput } from './ratecards.service.js';
import {
  createRateCardBody,
  rateCardParams,
  rateCardsQuery,
  updateRateCardBody,
} from './ratecards.validation.js';

const KEY = 'logistics.fare_rate_manage';

/** Admin panel `/admin/logistics/rate-cards`. */
export const rateCardsRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('rateCardsService');
  app.get<{
    Querystring: {
      warehouseId?: string;
      status?: string;
      on?: string;
      cursor?: string;
      limit: number;
    };
  }>(
    '/rate-cards',
    { schema: { ...rateCardsQuery, ...routeDocs(D.list) }, preHandler: globalRead(KEY) },
    async (req) => paginated(await service().list(req.query)),
  );
  app.get<{ Params: { id: string } }>(
    '/rate-cards/:id',
    { schema: { ...rateCardParams, ...routeDocs(D.detail) }, preHandler: globalRead(KEY) },
    async (req) => ok(await service().detail(req.params.id)),
  );
  app.post<{ Body: RateCardInput }>(
    '/rate-cards',
    { schema: { ...createRateCardBody, ...routeDocs(D.create) }, preHandler: globalWrite(KEY) },
    async (req, reply) => reply.code(201).send(ok(await service().create(callerOf(req), req.body))),
  );
  app.patch<{
    Params: { id: string };
    Body: { name?: string; effectiveUntil?: string; status?: 'RETIRED'; expectedVersion: number };
  }>(
    '/rate-cards/:id',
    { schema: { ...updateRateCardBody, ...routeDocs(D.update) }, preHandler: globalWrite(KEY) },
    async (req) => ok(await service().update(callerOf(req), req.params.id, req.body)),
  );
};
