import { internalAuth } from '@farmx/common/middleware';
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

const VALUE = Joi.string().trim().max(20);

const changeSchema = {
  body: Joi.object({
    key: Joi.string()
      .valid(...RULES.map((r) => r.key))
      .required(),
    value: VALUE.required().description('Yes or No, a percentage, or rupees: as the rule shows'),
    validFrom: DAY.required().description('First accounting day of the new value'),
    reason: REASON.required(),
  }),
};

const rule = Joi.object({
  key: Joi.string(),
  group: Joi.string(),
  label: Joi.string(),
  help: Joi.string(),
  unit: Joi.string().valid('YES_NO', 'PERCENT', 'RUPEES'),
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
        value: 'Yes',
        validFrom: '2027-04-01',
        reason: 'CA letter of 5 January 2027',
      },
    },
  ),
};

/** `GET /internal/accounting/rules?day=` (service token): percentages in basis points, money in paise. */
export const rulesInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.get<{ Querystring: { day: string } }>(
    '/rules',
    {
      schema: { querystring: Joi.object({ day: DAY.required() }), hide: true },
      onRequest: [internalAuth(token)],
    },
    async (req) => ok(await req.diScope.cradle.rulesService.inForce(req.query.day)),
  );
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
