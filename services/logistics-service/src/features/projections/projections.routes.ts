import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { callerOf, globalWrite } from '../../middleware/guards.js';
import { projectionsDocs as D } from './projections.docs.js';

/** `POST /admin/logistics/projections/resync` (GLOBAL `logistics.settings_manage`). */
export const projectionsRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    '/projections/resync',
    { schema: routeDocs(D.resync), preHandler: globalWrite('logistics.settings_manage') },
    async (req) => ok(await req.diScope.resolve('projectionsService').requestResync(callerOf(req))),
  );
};
