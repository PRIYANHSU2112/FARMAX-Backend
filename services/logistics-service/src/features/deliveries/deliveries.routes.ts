import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { driverOf, driverRead } from '../../middleware/guards.js';
import { deliveriesDocs as D } from './deliveries.docs.js';
import { deliveriesQuery, deliveryParams, scanParams } from './deliveries.validation.js';

/** Driver app `/driver-app/deliveries`, `/driver-app/scan/:code`. */
export const deliveriesRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('deliveriesService');
  app.get<{ Querystring: { status: string; q?: string; cursor?: string; limit: number } }>(
    '/deliveries',
    { schema: { ...deliveriesQuery, ...routeDocs(D.list) }, preHandler: driverRead },
    async (req) => {
      const { status, ...q } = req.query;
      return paginated(
        await service().list(driverOf(req), { ...q, ...(status === 'ALL' ? {} : { tab: status }) }),
      );
    },
  );
  app.get<{ Params: { shipmentId: string } }>(
    '/deliveries/:shipmentId',
    { schema: { ...deliveryParams, ...routeDocs(D.detail) }, preHandler: driverRead },
    async (req) => ok(await service().detail(driverOf(req), req.params.shipmentId)),
  );
  app.get<{ Params: { code: string } }>(
    '/scan/:code',
    { schema: { ...scanParams, ...routeDocs(D.scan) }, preHandler: driverRead },
    async (req) => ok(await service().scan(driverOf(req), req.params.code)),
  );
};
