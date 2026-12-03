import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import {
  type Audience,
  audRead,
  audWrite,
  callerOf,
  driverOf,
  driverRead,
  driverWrite,
} from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { custodyDocs, driverCustodyDocs as A } from './custody.docs.js';
import * as V from './custody.validation.js';

interface TripParams {
  Params: { tripId: string };
}

/** Driver app `/driver-app/trips/:tripId/custody/*` (pickup stepper). */
export const driverCustodyRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('custodyService');
  const base = '/trips/:tripId/custody';
  app.get<TripParams>(
    base,
    { schema: { ...V.tripParams, ...routeDocs(A.view) }, preHandler: driverRead },
    async (req) => ok(await service().view(driverOf(req), req.params.tripId)),
  );
  app.post<TripParams & { Body: { code: string } }>(
    `${base}/scans`,
    { schema: { ...V.scanBody, ...routeDocs(A.scan) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'custody.scan', 200, () =>
        service().scan(driverOf(req), req.params.tripId, req.body.code),
      ),
  );
  app.delete<{ Params: { tripId: string; packageId: string } }>(
    `${base}/scans/:packageId`,
    { schema: { ...V.unscanParams, ...routeDocs(A.unscan) }, preHandler: driverWrite },
    async (req) =>
      ok(await service().unscan(driverOf(req), req.params.tripId, req.params.packageId)),
  );
  app.put<TripParams & { Body: { checks: { key: string; ok: boolean }[] } }>(
    `${base}/condition`,
    { schema: { ...V.conditionBody, ...routeDocs(A.condition) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'custody.condition', 200, () =>
        service().condition(driverOf(req), req.params.tripId, req.body.checks),
      ),
  );
  app.post<
    TripParams & {
      Body: { type: string; packageIds: string[]; note?: string; photoReceipts?: string[] };
    }
  >(
    `${base}/issues`,
    { schema: { ...V.issueBody, ...routeDocs(A.issue) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'custody.issue', 200, () =>
        service().raiseIssue(driverOf(req), req.params.tripId, req.body),
      ),
  );
  app.post<
    TripParams & {
      Body: {
        packageId: string;
        loggerSerial: string;
        currentC: number;
        minC?: number | null;
        maxC?: number | null;
        loggerStarted: boolean;
        batteryPct?: number | null;
        readAt: string;
        source: 'MANUAL' | 'BLE' | 'NFC';
        photoReceipt?: string;
      };
    }
  >(
    `${base}/readings`,
    { schema: { ...V.readingBody, ...routeDocs(A.reading) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'custody.reading', 200, () =>
        service().reading(driverOf(req), req.params.tripId, req.body),
      ),
  );
  app.post<TripParams & { Body: { mileageStartKm: number; lat: number; lng: number } }>(
    `${base}/submit`,
    { schema: { ...V.submitBody, ...routeDocs(A.submit) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'custody.submit', 200, () =>
        service().submit(driverOf(req), req.params.tripId, req.body),
      ),
  );
};

/** Supervisor queue on both panels (same handlers). */
export const custodyRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = custodyDocs(aud);
    const KEY = 'logistics.custody_ack';
    const service = () => app.diContainer.resolve('custodyService');
    app.get<{
      Querystring: { warehouseId?: string; status?: string; cursor?: string; limit: number };
    }>(
      '/custody',
      { schema: { ...V.custodyQuery, ...routeDocs(D.list) }, preHandler: audRead(aud, KEY) },
      async (req) => paginated(await service().list(callerOf(req), req.query)),
    );
    app.get<{ Params: { id: string } }>(
      '/custody/:id',
      { schema: { ...V.custodyParams, ...routeDocs(D.detail) }, preHandler: audRead(aud, KEY) },
      async (req) => ok(await service().detail(callerOf(req), req.params.id)),
    );
    app.post<{ Params: { id: string }; Body: { expectedVersion: number } }>(
      '/custody/:id/confirm',
      { schema: { ...V.confirmBody, ...routeDocs(D.confirm) }, preHandler: audWrite(aud, KEY) },
      async (req) =>
        ok(await service().confirm(callerOf(req), req.params.id, req.body.expectedVersion)),
    );
    app.post<{ Params: { id: string }; Body: { reason: string; expectedVersion: number } }>(
      '/custody/:id/reject',
      { schema: { ...V.rejectBody, ...routeDocs(D.reject) }, preHandler: audWrite(aud, KEY) },
      async (req) => ok(await service().reject(callerOf(req), req.params.id, req.body)),
    );
    app.post<{
      Params: { id: string; issueId: string };
      Body: { action: 'ACCEPT_AS_IS' | 'REMOVE_PACKAGES' | 'REPACKED'; note: string };
    }>(
      '/custody/:id/issues/:issueId/resolve',
      {
        schema: { ...V.resolveIssueBody, ...routeDocs(D.resolveIssue) },
        preHandler: audWrite(aud, KEY),
      },
      async (req) =>
        ok(
          await service().resolveIssue(callerOf(req), req.params.id, req.params.issueId, req.body),
        ),
    );
  };
