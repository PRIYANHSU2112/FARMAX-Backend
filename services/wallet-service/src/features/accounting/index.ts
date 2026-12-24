// Public API of the accounting feature (D-84: what accounting-service reads from the wallet).
import { type FeedQuery, feedPage, feedPosition, feedQuery } from '@farmx/common/feeds';
import { ok } from '@farmx/common/response';
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { internalGuard } from '../../middleware/guards.js';
import { AccountingRepository } from './accounting.repository.js';

declare module '@fastify/awilix' {
  interface Cradle {
    accountingRepository: AccountingRepository;
  }
}

/** Mounted at `/internal/wallet/accounting` (service token; never routed by the gateway; not in Swagger). */
const accountingInternalRoutes: FastifyPluginAsync = async (app) => {
  const guard = internalGuard(app);
  if (guard === null) return;

  app.get<{ Querystring: FeedQuery }>(
    '/entries',
    { schema: { hide: true, querystring: feedQuery }, onRequest: [guard], logLevel: 'warn' },
    async (req) =>
      ok(
        feedPage(
          await req.diScope
            .resolve('accountingRepository')
            .entries(feedPosition(req.query.after), req.query.limit),
        ),
      ),
  );
  app.get<{ Querystring: { at: Date } }>(
    '/totals',
    {
      schema: { hide: true, querystring: Joi.object({ at: Joi.date().iso().required() }) },
      onRequest: [guard],
      logLevel: 'warn',
    },
    async (req) => {
      const [t, s] = await Promise.all([
        req.diScope.resolve('accountingRepository').totals(req.query.at),
        req.diScope.resolve('settingsService').current(),
      ]);
      // shortcut: points at today's value; a change of the value needs its history to rebuild old months.
      return ok({
        walletsPaise: Number(t.walletsPaise),
        pointsPaise: Number(t.points) * s.pointValuePaise,
      });
    },
  );
};

export const accountingInternalModule = defineModule({
  name: 'accounting-internal',
  prefix: '/internal/wallet/accounting',
  register: (container) => {
    container.register({ accountingRepository: asClass(AccountingRepository).singleton() });
  },
  routes: accountingInternalRoutes,
});
