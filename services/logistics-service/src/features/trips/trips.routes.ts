import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { driverOf, driverRead, driverWrite } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { tripsDocs as D } from './trips.docs.js';
import type { IssueType } from './trips.service.js';
import {
  declineBody,
  depotBody,
  issueBody,
  navigationQuery,
  positionQuery,
  tripIdParams,
} from './trips.validation.js';

interface Position {
  lat?: number;
  lng?: number;
}
const at = (q: Position) =>
  q.lat === undefined || q.lng === undefined ? null : { lat: q.lat, lng: q.lng };

/** Driver app: my trips, accept / decline, Back at depot, route, navigation. */
export const tripsRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('tripsService');
  app.get('/trips', { schema: routeDocs(D.mine), preHandler: driverRead }, async (req) =>
    ok(await service().myTrips(driverOf(req))),
  );
  app.post<{ Params: { tripId: string } }>(
    '/trips/:tripId/accept',
    { schema: { ...tripIdParams, ...routeDocs(D.accept) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'trips.accept', 200, () =>
        service().respond(driverOf(req), req.params.tripId, 'ACCEPTED', null),
      ),
  );
  app.post<{ Params: { tripId: string }; Body: { reason: string } }>(
    '/trips/:tripId/decline',
    { schema: { ...declineBody, ...routeDocs(D.decline) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'trips.decline', 200, () =>
        service().respond(driverOf(req), req.params.tripId, 'DECLINED', req.body.reason),
      ),
  );
  app.post<{ Params: { tripId: string }; Body: { lat: number; lng: number } }>(
    '/trips/:tripId/back-at-depot',
    { schema: { ...depotBody, ...routeDocs(D.depot) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'trips.depot', 200, () =>
        service().backAtDepot(driverOf(req), req.params.tripId, req.body),
      ),
  );
  app.post<{
    Body: { type: IssueType; tripId?: string; note?: string | null; lat?: number; lng?: number };
  }>(
    '/issues',
    { schema: { ...issueBody, ...routeDocs(D.issue) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'trips.issue', 200, () =>
        service().reportIssue(driverOf(req), req.body),
      ),
  );
  app.get<{ Querystring: Position }>(
    '/route',
    { schema: { ...positionQuery, ...routeDocs(D.route) }, preHandler: driverRead },
    async (req) => ok(await service().route(driverOf(req), at(req.query))),
  );
  app.get<{ Params: { shipmentId: string }; Querystring: Position }>(
    '/stops/:shipmentId/navigation',
    { schema: { ...navigationQuery, ...routeDocs(D.navigation) }, preHandler: driverRead },
    async (req) =>
      ok(await service().navigation(driverOf(req), req.params.shipmentId, at(req.query))),
  );
};
