import { paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { globalRead } from '../../middleware/guards.js';
import { auditDocs } from './audit.docs.js';
import { auditQuery } from './audit.validation.js';

interface AuditQuery {
  targetType?: string;
  targetId?: string;
  actorUserId?: string;
  cursor?: string;
  limit: number;
}

/** `GET /admin/logistics/audit` (GLOBAL). */
export const auditRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: AuditQuery }>(
    '/audit',
    {
      schema: { ...auditQuery, ...routeDocs(auditDocs.list) },
      preHandler: globalRead('drivers.view'),
    },
    async (req) => paginated(await req.diScope.resolve('auditService').list(req.query)),
  );
};
