import { approvalSlaDocs } from '@farmx/common/metrics';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { UnauthorizedError } from '@farmx/common/errors';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  admin,
  adminWrite,
  customerRead,
  customerWrite,
  internalGuard,
} from '../../middleware/guards.js';
import { actorOf } from '../audit/index.js';
import { ADMIN_MEMBERSHIP_DOCS, MEMBERSHIP_DOCS } from './membership.docs.js';
import type { BenefitType } from './membership.rules.js';
import type { AccountsFilter, ProgramInput, ProgramView } from './membership.types.js';
import {
  accountSchema,
  accountsSchema,
  backfillSchema,
  consumeBenefitSchema,
  createProgramSchema,
  discardProgramSchema,
  memberBenefitsSchema,
  programIdSchema,
  programsSchema,
  publishProgramSchema,
  releaseBenefitSchema,
  remindSchema,
  updateProgramSchema,
} from './membership.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('membershipService');
const programs = (req: FastifyRequest) => req.diScope.resolve('membershipProgramsService');

const userOf = (req: FastifyRequest): string => {
  if (req.user === null) throw new UnauthorizedError();
  return req.user.id;
};

const staffOf = (req: FastifyRequest) => {
  const actor = actorOf(req);
  if (actor.userId === null) throw new UnauthorizedError();
  return { ...actor, userId: actor.userId };
};

/** `If-Match: 3` / `"3"` / `W/"3"` → 3 (absent → undefined). */
const ifMatch = (req: FastifyRequest): number | undefined => {
  const raw = req.headers['if-match'];
  if (raw === undefined) return undefined;
  const n = Number(raw.replace(/^W\//, '').replaceAll('"', ''));
  return Number.isInteger(n) ? n : undefined;
};

/** Mounted at `/membership` (gateway `/v1/membership`). Customers: their own membership. */
export const membershipRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/status',
    { schema: { ...routeDocs(MEMBERSHIP_DOCS.status) }, preHandler: customerRead },
    async (req) => ok(await svc(req).status(userOf(req))),
  );
  app.post<{ Body: { days?: number } }>(
    '/lapse-reminder',
    {
      schema: { ...remindSchema, ...routeDocs(MEMBERSHIP_DOCS.remind) },
      preHandler: customerWrite('membership-remind', 10),
    },
    async (req) => ok(await svc(req).remind(userOf(req), req.body.days)),
  );
};

/**
 * Mounted at `/internal/membership` (service token; never routed by the gateway; not in Swagger).
 * Callers: order-service (checkout benefits), vet-service (free tele-consults) — D-72.
 */
export const membershipInternalRoutes: FastifyPluginAsync = async (app) => {
  const guard = internalGuard(app);
  if (guard === null) return;
  const benefits = (req: FastifyRequest) => req.diScope.resolve('membershipBenefitsService');

  app.get<{ Params: { userId: string }; Querystring: { refId?: string } }>(
    '/benefits/:userId',
    { schema: { hide: true, ...memberBenefitsSchema }, onRequest: [guard] },
    async (req) => ok(await benefits(req).forUser(req.params.userId, req.query.refId)),
  );
  app.post<{ Body: { userId: string; type: BenefitType; refId: string } }>(
    '/benefits/consume',
    { schema: { hide: true, ...consumeBenefitSchema }, onRequest: [guard] },
    async (req) => ok(await benefits(req).consume(req.body)),
  );
  app.post<{ Body: { type: BenefitType; refId: string } }>(
    '/benefits/release',
    { schema: { hide: true, ...releaseBenefitSchema }, onRequest: [guard] },
    async (req) => ok(await benefits(req).release(req.body)),
  );
};

/** Mounted at `/admin/membership` (gateway `/v1/admin/membership`). Staff only. */
export const membershipAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { status?: ProgramView['status'] } }>(
    '/programs',
    {
      schema: { ...programsSchema, ...routeDocs(ADMIN_MEMBERSHIP_DOCS.programs) },
      preHandler: admin('wallet.view'),
    },
    async (req) => ok(await programs(req).list(req.query.status)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/programs/sla',
    {
      schema: {
        querystring: statsQuery(),
        ...routeDocs(
          approvalSlaDocs({
            tag: ADMIN_MEMBERSHIP_DOCS.programs.tag,
            queue: 'membership programme drafts',
            permission: 'wallet.view',
            auth: ADMIN_MEMBERSHIP_DOCS.programs.auth,
            rule: 'Entry = a draft programme version is created; decision = a second admin publishes it, or it is discarded. SLA one working day.',
          }),
        ),
      },
      preHandler: admin('wallet.view'),
    },
    async (req) => ok(await programs(req).publishSla(req.query)),
  );
  app.get<{ Params: { id: string } }>(
    '/programs/:id',
    {
      schema: { ...programIdSchema, ...routeDocs(ADMIN_MEMBERSHIP_DOCS.program) },
      preHandler: admin('wallet.view'),
    },
    async (req) => ok(await programs(req).get(req.params.id)),
  );
  app.post<{ Body: ProgramInput }>(
    '/programs',
    {
      schema: { ...createProgramSchema, ...routeDocs(ADMIN_MEMBERSHIP_DOCS.create) },
      preHandler: adminWrite('wallet.configure'),
    },
    async (req, reply) => {
      void reply.code(201);
      return ok(await programs(req).create(staffOf(req), req.body));
    },
  );
  app.put<{ Params: { id: string }; Body: ProgramInput }>(
    '/programs/:id',
    {
      schema: { ...updateProgramSchema, ...routeDocs(ADMIN_MEMBERSHIP_DOCS.update) },
      preHandler: adminWrite('wallet.configure'),
    },
    async (req) =>
      ok(await programs(req).update(staffOf(req), req.params.id, ifMatch(req), req.body)),
  );
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/programs/:id/discard',
    {
      schema: { ...discardProgramSchema, ...routeDocs(ADMIN_MEMBERSHIP_DOCS.discard) },
      preHandler: adminWrite('wallet.configure'),
    },
    async (req) => ok(await programs(req).discard(staffOf(req), req.params.id, req.body.reason)),
  );
  app.post<{ Params: { id: string }; Body: { effectiveFrom?: string; reason: string } }>(
    '/programs/:id/publish',
    {
      schema: { ...publishProgramSchema, ...routeDocs(ADMIN_MEMBERSHIP_DOCS.publish) },
      preHandler: adminWrite('wallet.approve'),
    },
    async (req) => ok(await programs(req).publish(staffOf(req), req.params.id, req.body)),
  );

  app.get<{ Querystring: AccountsFilter }>(
    '/accounts',
    {
      schema: { ...accountsSchema, ...routeDocs(ADMIN_MEMBERSHIP_DOCS.accounts) },
      preHandler: admin('wallet.view'),
    },
    async (req) => paginated(await svc(req).accounts(req.query)),
  );
  app.get<{ Params: { userId: string } }>(
    '/accounts/:userId',
    {
      schema: { ...accountSchema, ...routeDocs(ADMIN_MEMBERSHIP_DOCS.account) },
      preHandler: admin('wallet.view'),
    },
    async (req) => ok(await svc(req).account(req.params.userId)),
  );
  app.get(
    '/stats',
    { schema: { ...routeDocs(ADMIN_MEMBERSHIP_DOCS.stats) }, preHandler: admin('wallet.view') },
    async (req) => ok(await svc(req).stats()),
  );

  app.post<{ Body: { reason: string } }>(
    '/backfill',
    {
      schema: { ...backfillSchema, ...routeDocs(ADMIN_MEMBERSHIP_DOCS.backfill) },
      preHandler: adminWrite('wallet.configure'),
    },
    async (req) => {
      const run = await svc(req).startBackfill(staffOf(req), req.body.reason);
      await req.diScope.resolve('jobsRuntime').enqueue('membership-backfill');
      return ok(run);
    },
  );
  app.get(
    '/backfill',
    {
      schema: { ...routeDocs(ADMIN_MEMBERSHIP_DOCS.backfillStatus) },
      preHandler: admin('wallet.view'),
    },
    async (req) => ok(await svc(req).backfillStatus()),
  );
};
