import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf } from '../../middleware/guards.js';
import { assetsDocs } from './assets.docs.js';
import type { ManualTarget } from './assets.service.js';
import * as V from './assets.validation.js';

const KEY = 'logistics.assets_manage';
const svc = (req: FastifyRequest) => req.diScope.resolve('assetsService');

interface ListQuery {
  warehouseId?: string;
  kind?: string;
  status?: string;
  q?: string;
  cursor?: string;
  limit: number;
}

/** D-67 cold-chain assets on both panels (same handlers). */
export const assetsRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = assetsDocs(aud);
    app.get<{ Querystring: ListQuery }>(
      '/assets',
      { schema: { ...V.assetsQuery, ...routeDocs(D.list) }, preHandler: audRead(aud, KEY) },
      async (req) => paginated(await svc(req).list(callerOf(req), req.query)),
    );
    app.get<{ Params: { id: string } }>(
      '/assets/:id',
      { schema: { ...V.idParams, ...routeDocs(D.detail) }, preHandler: audRead(aud, KEY) },
      async (req) => ok(await svc(req).detail(callerOf(req), req.params.id)),
    );
    app.post<{
      Body: {
        warehouseId: string;
        kind: 'SHIPPER' | 'LOGGER' | 'COOLANT';
        tags: string[];
        reuseLimit?: number | null;
      };
    }>(
      '/assets',
      { schema: { ...V.assetsCreate, ...routeDocs(D.create) }, preHandler: audWrite(aud, KEY) },
      async (req, reply) =>
        reply.code(201).send(ok(await svc(req).create(callerOf(req), req.body))),
    );
    app.post<{ Body: { assetIds: string[]; to: ManualTarget; reason?: string | null } }>(
      '/assets/transition',
      {
        schema: { ...V.assetsTransition, ...routeDocs(D.transition) },
        preHandler: audWrite(aud, KEY),
      },
      async (req) => ok(await svc(req).transition(callerOf(req), req.body)),
    );
    app.post<{ Body: { assetIds: string[]; toWarehouseId: string; note: string } }>(
      '/assets/move',
      { schema: { ...V.assetsMove, ...routeDocs(D.move) }, preHandler: audWrite(aud, KEY) },
      async (req) => ok(await svc(req).moveTo(callerOf(req), req.body)),
    );
    app.post<{
      Params: { id: string };
      Body: {
        calibratedAt: string;
        validUntil: string;
        certificateNo?: string | null;
        receipt?: string | null;
      };
    }>(
      '/assets/:id/calibrations',
      {
        schema: { ...V.calibrationCreate, ...routeDocs(D.calibrate) },
        preHandler: audWrite(aud, KEY),
      },
      async (req, reply) =>
        reply.code(201).send(ok(await svc(req).calibrate(callerOf(req), req.params.id, req.body))),
    );
  };
