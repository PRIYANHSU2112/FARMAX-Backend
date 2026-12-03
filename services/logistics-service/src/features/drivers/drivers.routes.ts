import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import {
  type Audience,
  audRead,
  callerOf,
  driverOf,
  driverRead,
  driverWrite,
} from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { driverAppDocs as A, driversDocs } from './drivers.docs.js';
import {
  consentBody,
  driverIdParams,
  driversQuery,
  mePatch,
  vehicleIdParams,
  vehiclesQuery,
} from './drivers.validation.js';

interface ListQuery {
  warehouseId?: string;
  eligible?: boolean;
  app?: boolean;
  refrigerated?: boolean;
  cursor?: string;
  limit: number;
}

/** Driver app `/driver-app/me`, `/driver-app/consents` (own profile only). */
export const driverAppRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('driversService');
  app.get('/me', { schema: routeDocs(A.me), preHandler: driverRead }, async (req) =>
    ok(await service().me(driverOf(req))),
  );
  app.patch<{ Body: { photoReceipt: string } }>(
    '/me',
    { schema: { ...mePatch, ...routeDocs(A.patchMe) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'me.photo', 200, () =>
        service().setPhoto(driverOf(req), req.body.photoReceipt),
      ),
  );
  app.post<{ Body: { type: 'LOCATION_TRACKING'; version: number } }>(
    '/consents',
    { schema: { ...consentBody, ...routeDocs(A.consent) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'consents', 200, () =>
        service().acceptConsent(driverOf(req), req.body),
      ),
  );
};

/** Driver / vehicle compliance on both panels (same handlers; scope differs by audience). */
export const driversRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = driversDocs(aud);
    const service = () => app.diContainer.resolve('driversService');
    const read = audRead(aud, 'drivers.view');
    app.get<{ Querystring: ListQuery }>(
      '/drivers',
      { schema: { ...driversQuery, ...routeDocs(D.list) }, preHandler: read },
      async (req) => paginated(await service().list(callerOf(req), req.query)),
    );
    app.get<{ Params: { driverId: string } }>(
      '/drivers/:driverId',
      { schema: { ...driverIdParams, ...routeDocs(D.detail) }, preHandler: read },
      async (req) => ok(await service().detail(callerOf(req), req.params.driverId)),
    );
    app.get<{ Querystring: ListQuery }>(
      '/vehicles',
      { schema: { ...vehiclesQuery, ...routeDocs(D.vehicles) }, preHandler: read },
      async (req) => paginated(await service().listVehicles(callerOf(req), req.query)),
    );
    app.get<{ Params: { vehicleId: string } }>(
      '/vehicles/:vehicleId',
      { schema: { ...vehicleIdParams, ...routeDocs(D.vehicle) }, preHandler: read },
      async (req) => ok(await service().vehicleDetail(callerOf(req), req.params.vehicleId)),
    );
  };
