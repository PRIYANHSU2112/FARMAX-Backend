import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { audRead, audWrite, callerOf } from '../../middleware/guards.js';
import { APPROVALS_DOCS as D } from './approvals.docs.js';
import type { ApprovalSubject, Tier } from './approvals.rules.js';
import * as V from './approvals.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('approvalsService');

/** Mounted at `/admin/wms` (gateway `/v1/admin/wms`): the approval matrix (GLOBAL admins). */
export const approvalsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { subject?: ApprovalSubject } }>(
    '/approval-rules',
    {
      schema: { ...V.listRulesSchema, ...routeDocs(D.list) },
      preHandler: audRead('admin', 'inventory.configure'),
    },
    async (req) => ok(await svc(req).list(req.query.subject)),
  );
  app.put<{
    Params: { subject: ApprovalSubject };
    Body: { expectedVersion: number; tiers: Tier[] };
  }>(
    '/approval-rules/:subject',
    {
      schema: { ...V.replaceRulesSchema, ...routeDocs(D.replace) },
      preHandler: audWrite('admin', 'inventory.configure'),
    },
    async (req) => ok(await svc(req).replace(callerOf(req), req.params.subject, req.body)),
  );
};
