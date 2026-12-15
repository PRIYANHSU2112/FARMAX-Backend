import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf } from '../../middleware/guards.js';
import { pageBody } from '../../middleware/paging.js';
import type { TeamTaskInput, TeamTaskPriority, TeamTaskStatus, TeamTaskType, TeamTaskUpdate } from './team.types.js';
import * as V from './team.validation.js';
import { teamWorkDocs } from './team.work.docs.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('teamWorkService');
const id = (req: FastifyRequest) => (req.params as { id: string }).id;

interface TaskQuery {
  warehouseId: string;
  status?: TeamTaskStatus;
  type?: TeamTaskType;
  assigneeId?: string;
  priority?: TeamTaskPriority;
  q?: string;
  page?: number;
  limit: number;
}

/** D-78 N01 / N02 / D12, both audiences (admin = GLOBAL grants). */
export const teamWorkRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = teamWorkDocs(aud);
    app.get<{ Querystring: { warehouseId: string } }>(
      '/team/summary',
      { schema: { ...V.summaryQuery, ...routeDocs(D.summary) }, preHandler: audRead(aud, 'warehouse.view') },
      async (req) => ok(await svc(req).summary(callerOf(req), req.query.warehouseId)),
    );
    app.get<{ Querystring: TaskQuery }>(
      '/team/tasks',
      { schema: { ...V.tasksQuery, ...routeDocs(D.tasks) }, preHandler: audRead(aud, 'fulfilment.supervise') },
      async (req) => {
        const { page, limit, ...f } = req.query;
        return pageBody(await svc(req).tasks(callerOf(req), f, { limit, ...(page === undefined ? {} : { page }) }));
      },
    );
    app.post<{ Body: TeamTaskInput }>(
      '/team/tasks',
      { schema: { ...V.createTaskSchema, ...routeDocs(D.create) }, preHandler: audWrite(aud, 'fulfilment.supervise') },
      async (req, reply) =>
        reply.code(201).send(ok(await svc(req).create(callerOf(req), req.body, String(req.headers['idempotency-key'])))),
    );
    app.get(
      '/team/tasks/:id',
      { schema: { ...V.taskParams, ...routeDocs(D.get) }, preHandler: audRead(aud, 'warehouse.view') },
      async (req) => ok(await svc(req).detail(callerOf(req), id(req))),
    );
    app.patch<{ Body: TeamTaskUpdate }>(
      '/team/tasks/:id',
      { schema: { ...V.updateTaskSchema, ...routeDocs(D.update) }, preHandler: audWrite(aud, 'warehouse.view') },
      async (req) => ok(await svc(req).update(callerOf(req), id(req), req.body)),
    );
    app.post<{ Body: { reason: string; expectedVersion: number } }>(
      '/team/tasks/:id/cancel',
      { schema: { ...V.cancelTaskSchema, ...routeDocs(D.cancel) }, preHandler: audWrite(aud, 'fulfilment.supervise') },
      async (req) => ok(await svc(req).cancel(callerOf(req), id(req), req.body)),
    );
  };
