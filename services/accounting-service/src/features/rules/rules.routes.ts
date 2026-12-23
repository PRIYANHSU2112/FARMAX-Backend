import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { at, day, docOf, id } from '../../docs/shared.js';
import { admin, adminWrite, callerOf } from '../../middleware/guards.js';
import { DAY, REASON } from '../../middleware/http.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { RULES } from './rules.catalog.js';
import type { RuleInput } from './rules.service.js';

const VALUE = Joi.alternatives(
  Joi.boolean().strict(),
  Joi.number().integer().min(0).strict(),
  Joi.string().max(40),
);

const changeSchema = {
  body: Joi.object({
    key: Joi.string()
      .valid(...RULES.map((r) => r.key))
      .required(),
    value: VALUE.required(),
    validFrom: DAY.required().description('First accounting day of the new value'),
    reason: REASON.required(),
  }),
};

const rule = Joi.object({
  key: Joi.string(),
  group: Joi.string(),
  label: Joi.string(),
  help: Joi.string(),
  kind: Joi.string().valid('boolean', 'number', 'string'),
  max: Joi.number().allow(null),
  standard: VALUE.description('value without any change'),
  value: VALUE.description('value in force today'),
  history: Joi.array().items(
    Joi.object({
      validFrom: day,
      value: VALUE,
      reason: Joi.string(),
      createdBy: id,
      createdAt: at,
    }),
  ),
}).meta({ className: 'AccountingRule' });

const D = {
  list: docOf(
    'List the accounting rules',
    'The choices the CA makes (TDS, GST on losses, reverse charge, points …) with the value in force today and every dated change.',
    'accounting.view',
    Joi.array().items(rule),
  ),
  change: docOf(
    'Change an accounting rule from a day on',
    'The old value stays for entries before `validFrom`. A day in a locked month is refused. Entries already in the test books follow at the next Rebuild.',
    'accounting.approve',
    rule,
    {
      status: 201,
      write: true,
      requestExample: {
        key: 'points.liability',
        value: true,
        validFrom: '2027-04-01',
        reason: 'CA letter of 5 January 2027',
      },
    },
  ),
};

export const rulesRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/rules',
    { schema: routeDocs(D.list), preHandler: admin('accounting.view') },
    async (req) => ok(await req.diScope.cradle.rulesService.list()),
  );
  app.post<{ Body: RuleInput }>(
    '/rules',
    {
      schema: { ...changeSchema, ...routeDocs(D.change) },
      preHandler: adminWrite('accounting.approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'rule.change', 201, () =>
        req.diScope.cradle.rulesService.change(callerOf(req), req.body),
      ),
  );
};
