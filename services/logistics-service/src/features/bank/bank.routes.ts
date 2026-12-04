import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import {
  callerOf,
  driverOf,
  driverRead,
  driverWrite,
  globalRead,
  globalWrite,
} from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { bankDocs as D } from './bank.docs.js';
import type { BankSubmit } from './bank.service.js';
import {
  bankBody,
  bankListQuery,
  bankParams,
  bankRejectBody,
  ifscParams,
} from './bank.validation.js';

const KEY = 'logistics.bank_change_approve';

/** Driver app `/driver-app/bank`. */
export const driverBankRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('bankService');
  app.get('/bank', { schema: routeDocs(D.mine), preHandler: driverRead }, async (req) =>
    ok(await service().mine(driverOf(req))),
  );
  app.get<{ Params: { code: string } }>(
    '/bank/ifsc/:code',
    { schema: { ...ifscParams, ...routeDocs(D.ifsc) }, preHandler: driverRead },
    async (req) => ok(await service().ifsc(req.params.code)),
  );
  app.put<{ Body: BankSubmit }>(
    '/bank',
    { schema: { ...bankBody, ...routeDocs(D.submit) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'bank.submit', 200, () =>
        service().submit(driverOf(req), req.body),
      ),
  );
};

/** Admin panel `/admin/logistics/bank-accounts` (finance). */
export const bankAdminRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('bankService');
  app.get<{ Querystring: { status?: string; driverId?: string; cursor?: string; limit: number } }>(
    '/bank-accounts',
    { schema: { ...bankListQuery, ...routeDocs(D.list) }, preHandler: globalRead(KEY) },
    async (req) => paginated(await service().list(req.query)),
  );
  app.get<{ Params: { id: string } }>(
    '/bank-accounts/:id',
    { schema: { ...bankParams, ...routeDocs(D.detail) }, preHandler: globalRead(KEY) },
    async (req) => ok(await service().detail(req.params.id, callerOf(req))),
  );
  app.post<{ Params: { id: string } }>(
    '/bank-accounts/:id/approve',
    { schema: { ...bankParams, ...routeDocs(D.approve) }, preHandler: globalWrite(KEY) },
    async (req) => ok(await service().approve(callerOf(req), req.params.id)),
  );
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/bank-accounts/:id/reject',
    { schema: { ...bankRejectBody, ...routeDocs(D.reject) }, preHandler: globalWrite(KEY) },
    async (req) => ok(await service().reject(callerOf(req), req.params.id, req.body.reason)),
  );
};
