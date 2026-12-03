import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { driverOf, driverRead } from '../../middleware/guards.js';
import { homeDocs as D } from './home.docs.js';

/** Driver app `/driver-app/home`, `/driver-app/contacts`. */
export const homeRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('homeService');
  app.get('/home', { schema: routeDocs(D.home), preHandler: driverRead }, async (req) =>
    ok(await service().home(driverOf(req))),
  );
  app.get('/contacts', { schema: routeDocs(D.contacts), preHandler: driverRead }, async (req) =>
    ok(await service().contacts(driverOf(req))),
  );
};
