// Public API of the accounting feature (D-84: what accounting-service reads from vet-service).
import { type FeedQuery, feedPage, feedPosition, feedQuery } from '@farmx/common/feeds';
import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';
import type { FastifyPluginAsync } from 'fastify';

import { AccountingRepository } from './accounting.repository.js';

declare module '@fastify/awilix' {
  interface Cradle {
    accountingRepository: AccountingRepository;
  }
}

/** Mounted at `/internal/vet/accounting` (service token; never routed by the gateway; not in Swagger). */
const accountingInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const onRequest = [internalAuth(token)];
  for (const [path, read] of [
    ['/consultations', 'consultations'],
    ['/lab-bookings', 'labBookings'],
  ] as const)
    app.get<{ Querystring: FeedQuery }>(
      path,
      { schema: { hide: true, querystring: feedQuery }, onRequest, logLevel: 'warn' },
      async (req) => {
        const repo = req.diScope.resolve('accountingRepository');
        return ok(feedPage(await repo[read](feedPosition(req.query.after), req.query.limit)));
      },
    );
};

export const accountingInternalModule = defineModule({
  name: 'accounting-internal',
  prefix: '/internal/vet/accounting',
  register: (container) => {
    container.register({ accountingRepository: asClass(AccountingRepository).singleton() });
  },
  routes: accountingInternalRoutes,
});
