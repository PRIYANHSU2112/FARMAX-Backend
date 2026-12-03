import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { actorOf, adminRead, adminWrite } from '../../middleware/guards.js';
import { INDEXING_DOCS as D } from './indexing.docs.js';
import type { IndexName } from './indexing.indexes.js';
import type { EntityTaskType } from './indexing.repository.js';
import * as V from './indexing.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('indexingService');
type TaskType = EntityTaskType | 'REINDEX';

/** Admin panel `/admin/search` (GLOBAL `search.admin`): indexes, reindex, tasks, retry. */
export const indexingAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/indexes',
    { schema: routeDocs(D.indexes), preHandler: adminRead('search.admin') },
    async (req) => ok(await svc(req).indexes()),
  );
  app.post<{ Params: { name: IndexName }; Body: { reason: string } }>(
    '/indexes/:name/reindex',
    {
      schema: { ...V.reindexSchema, ...routeDocs(D.reindex) },
      preHandler: adminWrite('search.admin'),
    },
    async (req) => ok(await svc(req).reindex(actorOf(req), req.params.name, req.body.reason)),
  );
  app.get<{
    Querystring: {
      status: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED';
      type?: TaskType;
      cursor?: string;
      limit: number;
    };
  }>(
    '/tasks',
    { schema: { ...V.tasksSchema, ...routeDocs(D.tasks) }, preHandler: adminRead('search.admin') },
    async (req) => paginated(await svc(req).tasks(req.query)),
  );
  app.post<{ Body: { ids?: string[]; type?: TaskType; reason: string } }>(
    '/tasks/retry',
    { schema: { ...V.retrySchema, ...routeDocs(D.retry) }, preHandler: adminWrite('search.admin') },
    async (req) => ok(await svc(req).retry(actorOf(req), req.body)),
  );
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/tasks/:id/retry',
    {
      schema: { ...V.retryOneSchema, ...routeDocs(D.retryOne) },
      preHandler: adminWrite('search.admin'),
    },
    async (req) => ok(await svc(req).retryOne(actorOf(req), req.params.id, req.body.reason)),
  );
};
