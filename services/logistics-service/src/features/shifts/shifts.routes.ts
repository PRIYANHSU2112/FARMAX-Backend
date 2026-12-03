import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import type { PingPoint } from '../../adapters/warehouse-client.js';
import {
  type Audience,
  audRead,
  callerOf,
  driverOf,
  driverPings,
  driverRead,
  driverWrite,
} from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { driverShiftsDocs as A, shiftsDocs } from './shifts.docs.js';
import type { StartInput } from './shifts.service.js';
import { pingsBody, shiftIdParams, shiftsQuery, startBody } from './shifts.validation.js';

/** Driver app: Start Shift sheet, start, running shift, GPS pings. */
export const driverShiftsRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('shiftsService');
  app.get(
    '/shift/start-sheet',
    { schema: routeDocs(A.sheet), preHandler: driverRead },
    async (req) => ok(await service().startSheet(driverOf(req))),
  );
  app.post<{ Body: StartInput }>(
    '/shifts',
    { schema: { ...startBody, ...routeDocs(A.start) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'shifts.start', 201, () =>
        service().start(driverOf(req), req.body),
      ),
  );
  app.get(
    '/shifts/current',
    { schema: routeDocs(A.current), preHandler: driverRead },
    async (req) => ok(await service().current(driverOf(req))),
  );
  app.post<{ Body: { points: PingPoint[] } }>(
    '/pings',
    {
      schema: { ...pingsBody, ...routeDocs(A.pings) },
      preHandler: driverPings,
    },
    async (req) => ok(await service().pings(driverOf(req), req.body.points)),
  );
};

interface ListQuery {
  warehouseId?: string;
  status?: string;
  driverId?: string;
  cursor?: string;
  limit: number;
}

/** Shifts on both panels (same handlers). */
export const shiftsRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = shiftsDocs(aud);
    const service = () => app.diContainer.resolve('shiftsService');
    const read = audRead(aud, 'drivers.view');
    app.get<{ Querystring: ListQuery }>(
      '/shifts',
      { schema: { ...shiftsQuery, ...routeDocs(D.list) }, preHandler: read },
      async (req) => paginated(await service().list(callerOf(req), req.query)),
    );
    app.get<{ Params: { id: string } }>(
      '/shifts/:id',
      { schema: { ...shiftIdParams, ...routeDocs(D.detail) }, preHandler: read },
      async (req) => ok(await service().detail(callerOf(req), req.params.id)),
    );
  };
