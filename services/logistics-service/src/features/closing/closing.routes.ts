import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { driverOf, driverRead, driverWrite } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { closingDocs as D } from './closing.docs.js';
import { endBody, returnScanBody } from './closing.validation.js';

/** Driver app `/driver-app/shifts/current/end-sheet|returns/scan|end`. */
export const closingRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('closingService');
  app.get(
    '/shifts/current/end-sheet',
    { schema: routeDocs(D.sheet), preHandler: driverRead },
    async (req) => ok(await service().endSheet(driverOf(req))),
  );
  app.post<{ Body: { code: string } }>(
    '/shifts/current/returns/scan',
    { schema: { ...returnScanBody, ...routeDocs(D.returnScan) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'shifts.return', 200, () =>
        service().returnScan(driverOf(req), req.body.code),
      ),
  );
  app.post<{
    Body: {
      odometerKm: number;
      odometerPhotoReceipt?: string;
      coolantReturned?: number;
      lat: number;
      lng: number;
    };
  }>(
    '/shifts/current/end',
    { schema: { ...endBody, ...routeDocs(D.end) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'shifts.end', 200, () => service().end(driverOf(req), req.body)),
  );
};
