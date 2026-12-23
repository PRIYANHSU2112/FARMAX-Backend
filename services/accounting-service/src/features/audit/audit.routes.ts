import { paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { at, docOf, id } from '../../docs/shared.js';
import { admin } from '../../middleware/guards.js';
import { PAGE } from '../../middleware/http.js';
import { pageOf } from '../../shared/helpers.js';
import { AUDIT_TARGETS, type AuditQuery } from './audit.repository.js';

export const historyDoc = Joi.array().items(
  Joi.object({
    action: Joi.string(),
    actorUserId: id.allow(null),
    reason: Joi.string().allow(null),
    createdAt: at,
  }),
);

const listSchema = {
  querystring: Joi.object({
    ...PAGE,
    targetType: Joi.string().valid(...AUDIT_TARGETS),
    targetId: Joi.string().trim().max(60),
  }),
};

const listDoc = docOf(
  'Accounting audit trail',
  'Every change in accounting, newest first: who, when, from where, before and after. Rows can never be edited or deleted.',
  'accounting.view',
  Joi.object({
    id,
    actorUserId: id.allow(null),
    action: Joi.string(),
    targetType: Joi.string(),
    targetId: Joi.string(),
    before: Joi.object().unknown().allow(null),
    after: Joi.object().unknown().allow(null),
    reason: Joi.string().allow(null),
    ip: Joi.string().allow(null),
    requestId: Joi.string().allow(null),
    createdAt: at,
  }).meta({ className: 'AccountingAuditRow' }),
  { paginated: true },
);

export const auditRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: AuditQuery }>(
    '/audit',
    { schema: { ...listSchema, ...routeDocs(listDoc) }, preHandler: admin('accounting.view') },
    async (req) =>
      paginated(pageOf(await req.diScope.cradle.auditRepository.list(req.query), req.query.limit)),
  );
};
