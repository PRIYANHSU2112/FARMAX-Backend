import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { callerOf, globalRead, globalWrite } from '../../middleware/guards.js';
import { deliveryCostsDocs as D } from './deliverycosts.docs.js';
import type { GroupBy } from './deliverycosts.repository.js';
import * as V from './deliverycosts.validation.js';

/** Admin panel `/admin/logistics/delivery-margin` + `/delivery-rates/suggestions` (D-80 P8). */
export const deliveryCostsRoutes: FastifyPluginAsync = async (app) => {
  const s = () => app.diContainer.resolve('deliveryCostsService');
  app.get<{ Querystring: { from: string; to: string; groupBy: GroupBy } }>(
    '/delivery-margin',
    {
      schema: { ...V.marginQuery, ...routeDocs(D.margin) },
      preHandler: globalRead('delivery_margin.view'),
    },
    async (req) => ok(await s().margin(req.query)),
  );
  app.get<{ Querystring: { status?: string; month?: string; cursor?: string; limit: number } }>(
    '/delivery-rates/suggestions',
    {
      schema: { ...V.suggestionsQuery, ...routeDocs(D.suggestions) },
      preHandler: globalRead('delivery_rates.view'),
    },
    async (req) => paginated(await s().suggestions(req.query)),
  );
  app.post<{ Params: { id: string }; Body: { reason: string; basePaise?: number } }>(
    '/delivery-rates/suggestions/:id/apply',
    {
      schema: { ...V.applySuggestionBody, ...routeDocs(D.apply) },
      preHandler: globalWrite('delivery_rates.manage'),
    },
    async (req) => ok(await s().apply(callerOf(req), req.params.id, req.body)),
  );
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/delivery-rates/suggestions/:id/dismiss',
    {
      schema: { ...V.dismissSuggestionBody, ...routeDocs(D.dismiss) },
      preHandler: globalWrite('delivery_rates.manage'),
    },
    async (req) => ok(await s().dismiss(callerOf(req), req.params.id, req.body)),
  );
};
