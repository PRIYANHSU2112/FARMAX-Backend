import { approvalSlaDocs } from '@farmx/common/metrics';
import { UnauthorizedError } from '@farmx/common/errors';
import { ok, paginated } from '@farmx/common/response';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, adminWrite, customerRead, customerWrite } from '../../middleware/guards.js';
import { idempotencyKeyOf, requestHash } from '../../middleware/http.js';
import { actorOf } from '../audit/index.js';
import { ADMIN_REFERRALS_DOCS, REFERRALS_DOCS } from './referrals.docs.js';
import type { AdminReferralFilter } from './referrals.repository.js';
import {
  adminListSchema,
  adminStatsSchema,
  claimSchema,
  decideSchema,
  disableCodeSchema,
  listSchema,
  referralIdSchema,
} from './referrals.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('referralsService');

const userOf = (req: FastifyRequest): string => {
  if (req.user === null) throw new UnauthorizedError();
  return req.user.id;
};

const staffOf = (req: FastifyRequest) => {
  const actor = actorOf(req);
  if (actor.userId === null) throw new UnauthorizedError();
  return { ...actor, userId: actor.userId };
};

/** Mounted at `/referrals` (gateway `/v1/referrals`). Customers: their own code and referrals. */
export const referralsRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/me',
    { schema: { ...routeDocs(REFERRALS_DOCS.me) }, preHandler: customerRead },
    async (req) => ok(await svc(req).me(userOf(req))),
  );
  app.get<{ Querystring: { cursor?: string; limit: number } }>(
    '/me/list',
    { schema: { ...listSchema, ...routeDocs(REFERRALS_DOCS.list) }, preHandler: customerRead },
    async (req) => paginated(await svc(req).list(userOf(req), req.query)),
  );
  app.post<{ Body: { code: string } }>(
    '/claim',
    {
      schema: { ...claimSchema, ...routeDocs(REFERRALS_DOCS.claim) },
      preHandler: customerWrite('referral-claim', 5),
    },
    async (req) =>
      ok(
        await svc(req).claim(
          userOf(req),
          idempotencyKeyOf(req),
          requestHash({ code: req.body.code.trim().toUpperCase() }),
          req.body.code,
        ),
      ),
  );
};

/** Mounted at `/admin/referrals` (gateway `/v1/admin/referrals`). Staff only. */
export const referralsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: AdminReferralFilter }>(
    '/',
    {
      schema: { ...adminListSchema, ...routeDocs(ADMIN_REFERRALS_DOCS.list) },
      preHandler: admin('wallet.view'),
    },
    async (req) => paginated(await svc(req).adminList(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/stats',
    {
      schema: { ...adminStatsSchema, ...routeDocs(ADMIN_REFERRALS_DOCS.stats) },
      preHandler: admin('wallet.view'),
    },
    async (req) => ok(await svc(req).adminStats(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/sla',
    {
      schema: {
        querystring: statsQuery(),
        ...routeDocs(
          approvalSlaDocs({
            tag: ADMIN_REFERRALS_DOCS.list.tag,
            queue: 'referrals on hold',
            permission: 'wallet.view',
            auth: ADMIN_REFERRALS_DOCS.list.auth,
            rule: 'Entry = a qualifying order arrives but the referral is flagged or over the monthly cap; decision = approved, rejected or closed. Holds from before this report existed are not counted. SLA one working day.',
          }),
        ),
      },
      preHandler: admin('wallet.view'),
    },
    async (req) => ok(await svc(req).holdSla(req.query)),
  );
  app.get<{ Params: { id: string } }>(
    '/:id',
    {
      schema: { ...referralIdSchema, ...routeDocs(ADMIN_REFERRALS_DOCS.get) },
      preHandler: admin('wallet.view'),
    },
    async (req) => ok(await svc(req).adminGet(req.params.id)),
  );
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/:id/approve',
    {
      schema: { ...decideSchema, ...routeDocs(ADMIN_REFERRALS_DOCS.approve) },
      preHandler: adminWrite('wallet.approve'),
    },
    async (req) => ok(await svc(req).approve(staffOf(req), req.params.id, req.body.reason)),
  );
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/:id/reject',
    {
      schema: { ...decideSchema, ...routeDocs(ADMIN_REFERRALS_DOCS.reject) },
      preHandler: adminWrite('wallet.approve'),
    },
    async (req) => ok(await svc(req).reject(staffOf(req), req.params.id, req.body.reason)),
  );
  app.post<{ Params: { code: string }; Body: { reason: string } }>(
    '/codes/:code/disable',
    {
      schema: { ...disableCodeSchema, ...routeDocs(ADMIN_REFERRALS_DOCS.disableCode) },
      preHandler: adminWrite('wallet.adjust'),
    },
    async (req) => ok(await svc(req).disableCode(staffOf(req), req.params.code, req.body.reason)),
  );
};
