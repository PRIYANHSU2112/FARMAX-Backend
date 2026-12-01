import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { farmerOf, farmerRead, farmerWrite } from '../../middleware/guards.js';
import { idempotencyKeyOf, ifMatchOf, optionalIfMatchOf } from '../../middleware/http.js';
import { flocksDocs as D } from './flocks.docs.js';
import type {
  AdjustmentInput,
  FlockClose,
  FlockInput,
  FlockStatus,
  FlockUpdate,
  ShedInput,
  ShedStatus,
  ShedUpdate,
} from './flocks.types.js';
import * as V from './flocks.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('flocksService');

interface Id {
  Params: { id: string };
}
interface Farm {
  Params: { farmId: string };
}

/** Farmer app (`/vet`): sheds → flocks → bird-count ledger + egg log (D-63, C-21b / C-21c). */
export const flocksRoutes: FastifyPluginAsync = async (app) => {
  app.get<Farm & { Querystring: { status?: ShedStatus } }>(
    '/farms/:farmId/sheds',
    { schema: { ...V.listShedsSchema, ...routeDocs(D.listSheds) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).listSheds(farmerOf(req), req.params.farmId, req.query.status)),
  );
  app.post<Farm & { Body: ShedInput }>(
    '/farms/:farmId/sheds',
    { schema: { ...V.createShedSchema, ...routeDocs(D.createShed) }, preHandler: farmerWrite },
    async (req, reply) =>
      reply
        .code(201)
        .send(ok(await svc(req).createShed(farmerOf(req), req.params.farmId, req.body))),
  );
  app.patch<Id & { Body: ShedUpdate }>(
    '/sheds/:id',
    { schema: { ...V.updateShedSchema, ...routeDocs(D.updateShed) }, preHandler: farmerWrite },
    async (req) =>
      ok(await svc(req).updateShed(farmerOf(req), req.params.id, ifMatchOf(req), req.body)),
  );
  app.post<Id>(
    '/sheds/:id/archive',
    { schema: { ...V.shedIdSchema, ...routeDocs(D.archiveShed) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).archiveShed(farmerOf(req), req.params.id)),
  );
  app.post<Id & { Body: FlockInput }>(
    '/sheds/:id/flocks',
    { schema: { ...V.placeFlockSchema, ...routeDocs(D.placeFlock) }, preHandler: farmerWrite },
    async (req, reply) =>
      reply.code(201).send(ok(await svc(req).placeFlock(farmerOf(req), req.params.id, req.body))),
  );
  app.get<Farm & { Querystring: { status?: FlockStatus } }>(
    '/farms/:farmId/flocks',
    { schema: { ...V.listFlocksSchema, ...routeDocs(D.listFlocks) }, preHandler: farmerRead },
    async (req) =>
      ok(await svc(req).listFlocks(farmerOf(req), req.params.farmId, req.query.status)),
  );
  app.get<Id>(
    '/flocks/:id',
    { schema: { ...V.flockIdSchema, ...routeDocs(D.getFlock) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).getFlock(farmerOf(req), req.params.id)),
  );
  app.patch<Id & { Body: FlockUpdate }>(
    '/flocks/:id',
    { schema: { ...V.updateFlockSchema, ...routeDocs(D.updateFlock) }, preHandler: farmerWrite },
    async (req) =>
      ok(await svc(req).updateFlock(farmerOf(req), req.params.id, ifMatchOf(req), req.body)),
  );
  app.post<Id & { Body: FlockClose }>(
    '/flocks/:id/close',
    { schema: { ...V.closeFlockSchema, ...routeDocs(D.closeFlock) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).closeFlock(farmerOf(req), req.params.id, req.body)),
  );
  app.post<Id & { Body: AdjustmentInput }>(
    '/flocks/:id/adjustments',
    { schema: { ...V.adjustSchema, ...routeDocs(D.adjust) }, preHandler: farmerWrite },
    async (req, reply) => {
      const key = idempotencyKeyOf(req);
      const result = await svc(req).adjust(farmerOf(req), req.params.id, key, req.body);
      if (result.replayed) void reply.header('idempotent-replayed', 'true');
      return reply.code(result.status).send(ok(result.body));
    },
  );
  app.get<Id & { Querystring: { cursor?: string; limit: number } }>(
    '/flocks/:id/adjustments',
    {
      schema: { ...V.listAdjustmentsSchema, ...routeDocs(D.listAdjustments) },
      preHandler: farmerRead,
    },
    async (req) =>
      paginated(await svc(req).listAdjustments(farmerOf(req), req.params.id, req.query)),
  );
  app.put<{ Params: { id: string; date: string }; Body: { eggsCollected: number } }>(
    '/flocks/:id/production/:date',
    { schema: { ...V.productionSchema, ...routeDocs(D.putProduction) }, preHandler: farmerWrite },
    async (req) =>
      ok(
        await svc(req).putProduction(
          farmerOf(req),
          req.params.id,
          req.params.date,
          req.body.eggsCollected,
          optionalIfMatchOf(req),
        ),
      ),
  );
  app.get<Id & { Querystring: { days: number } }>(
    '/flocks/:id/trend',
    { schema: { ...V.trendSchema, ...routeDocs(D.trend) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).trend(farmerOf(req), req.params.id, req.query.days)),
  );
};
