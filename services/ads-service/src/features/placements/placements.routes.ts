import { UnauthorizedError } from '@farmx/common/errors';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, adminWrite } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { type Actor, actorOf } from '../audit/index.js';
import { PLACEMENT_DOCS, RATE_CARD_DOCS } from './placements.docs.js';
import type {
  DecideRateCardInput,
  PlacementCode,
  ProposeRateCardInput,
  RateCardListQuery,
  UpdatePlacementInput,
  UpdateRateCardInput,
} from './placements.types.js';
import {
  approveRateCardSchema,
  getRateCardSchema,
  listRateCardsSchema,
  proposeRateCardSchema,
  rejectRateCardSchema,
  updatePlacementSchema,
  updateRateCardSchema,
  withdrawRateCardSchema,
} from './placements.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('placementsService');
const staffOf = (req: FastifyRequest): Actor & { userId: string } => {
  const actor = actorOf(req);
  if (actor.userId === null) throw new UnauthorizedError();
  return { ...actor, userId: actor.userId };
};

interface Id {
  Params: { id: string };
}

/** Mounted at `/admin/ads` (gateway: `/v1/admin/ads`). Staff: placements and rate cards. */
export const placementsRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/placements',
    { schema: routeDocs(PLACEMENT_DOCS.list), preHandler: admin('ads.view') },
    async (req) => ok(await svc(req).listPlacements()),
  );

  app.patch<{ Params: { code: PlacementCode }; Body: UpdatePlacementInput }>(
    '/placements/:code',
    {
      schema: { ...updatePlacementSchema, ...routeDocs(PLACEMENT_DOCS.update) },
      preHandler: adminWrite('ads.configure'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'placement.update', 200, () =>
        svc(req).updatePlacement(staffOf(req), req.params.code, req.body),
      ),
  );

  app.get<{ Querystring: RateCardListQuery }>(
    '/rate-cards',
    {
      schema: { ...listRateCardsSchema, ...routeDocs(RATE_CARD_DOCS.list) },
      preHandler: admin('ads.view'),
    },
    async (req) => paginated(await svc(req).listRateCards(req.query)),
  );

  app.get<Id>(
    '/rate-cards/:id',
    {
      schema: { ...getRateCardSchema, ...routeDocs(RATE_CARD_DOCS.get) },
      preHandler: admin('ads.view'),
    },
    async (req) => ok(await svc(req).getRateCard(req.params.id)),
  );

  app.post<{ Body: ProposeRateCardInput }>(
    '/rate-cards',
    {
      schema: { ...proposeRateCardSchema, ...routeDocs(RATE_CARD_DOCS.propose) },
      preHandler: adminWrite('ads.configure'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'rate-card.propose', 201, () =>
        svc(req).proposeRateCard(staffOf(req), req.body),
      ),
  );

  app.patch<Id & { Body: UpdateRateCardInput }>(
    '/rate-cards/:id',
    {
      schema: { ...updateRateCardSchema, ...routeDocs(RATE_CARD_DOCS.update) },
      preHandler: adminWrite('ads.configure'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'rate-card.update', 200, () =>
        svc(req).updateRateCard(staffOf(req), req.params.id, req.body),
      ),
  );

  app.post<Id & { Body: DecideRateCardInput }>(
    '/rate-cards/:id/approve',
    {
      schema: { ...approveRateCardSchema, ...routeDocs(RATE_CARD_DOCS.approve) },
      preHandler: adminWrite('ads.rates_approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'rate-card.approve', 200, () =>
        svc(req).decideRateCard(staffOf(req), req.params.id, 'APPROVED', req.body),
      ),
  );

  app.post<Id & { Body: DecideRateCardInput }>(
    '/rate-cards/:id/reject',
    {
      schema: { ...rejectRateCardSchema, ...routeDocs(RATE_CARD_DOCS.reject) },
      preHandler: adminWrite('ads.rates_approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'rate-card.reject', 200, () =>
        svc(req).decideRateCard(staffOf(req), req.params.id, 'REJECTED', req.body),
      ),
  );

  app.post<Id & { Body: DecideRateCardInput }>(
    '/rate-cards/:id/withdraw',
    {
      schema: { ...withdrawRateCardSchema, ...routeDocs(RATE_CARD_DOCS.withdraw) },
      preHandler: adminWrite('ads.configure'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'rate-card.withdraw', 200, () =>
        svc(req).withdrawRateCard(staffOf(req), req.params.id, req.body),
      ),
  );
};
