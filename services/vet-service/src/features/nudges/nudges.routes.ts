import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { farmerOf, farmerRead, farmerWrite } from '../../middleware/guards.js';

import { nudgesDocs as D } from './nudges.docs.js';
import * as V from './nudges.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('nudgesService');

interface Id {
  Params: { id: string };
}

/** Farmer `/vet`: reminder pop-up (screen 19). */
export const nudgesRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { farmId: string } }>(
    '/me/nudges',
    { schema: { ...V.listSchema, ...routeDocs(D.list) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).list(farmerOf(req), req.query.farmId)),
  );
  app.post<Id>(
    '/me/nudges/:id/dismiss',
    { schema: { ...V.dismissSchema, ...routeDocs(D.dismiss) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).dismiss(farmerOf(req), req.params.id)),
  );
  app.post<Id & { Body: { until: Date } }>(
    '/me/nudges/:id/snooze',
    { schema: { ...V.snoozeSchema, ...routeDocs(D.snooze) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).snooze(farmerOf(req), req.params.id, req.body.until)),
  );
};
