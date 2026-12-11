import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf } from '../../middleware/guards.js';
import { type Paging, pageBody } from '../../middleware/paging.js';
import { valuationDocs } from './valuation.docs.js';
import * as V from './valuation.validation.js';

type Q = Record<string, string | number | boolean | undefined>;
const q = (req: FastifyRequest) => req.query as Q;
const prm = (req: FastifyRequest) => req.params as Record<string, string>;
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed view of the validated body
const b = <T>(req: FastifyRequest) => req.body as T;
const svc = (req: FastifyRequest) => req.diScope.resolve('valuationService');
const paging = (req: FastifyRequest): Paging => ({
  limit: Number(q(req).limit ?? 20),
  ...(q(req).cursor === undefined ? {} : { cursor: String(q(req).cursor) }),
});

/** D-77 W21.09 valuation (FarmX-owned stock) + landed charges of a receiving. Runs / decisions on the admin panel. */
export const valuationRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = valuationDocs(aud);
    const r = (key: string) => audRead(aud, key);

    app.get('/valuation/periods', { schema: routeDocs(D.periods), preHandler: r('inventory.view') }, async (req) => ok(await svc(req).periods()));
    app.get('/valuation/periods/:period', { schema: { ...V.summaryQuery, ...routeDocs(D.summary) }, preHandler: r('inventory.view') }, async (req) => {
      const caller = callerOf(req);
      const wh = q(req).warehouseId === undefined ? undefined : String(q(req).warehouseId);
      if (wh !== undefined) caller.access.require('inventory.view', wh);
      return ok(await svc(req).summary(caller.access.scope('inventory.view'), prm(req).period ?? '', wh));
    });
    app.get('/valuation/snapshots', { schema: { ...V.snapshotsQuery, ...routeDocs(D.snapshots) }, preHandler: r('inventory.view') }, async (req) =>
      pageBody(
        await svc(req).snapshots(
          callerOf(req),
          {
            period: String(q(req).period),
            ...(q(req).warehouseId === undefined ? {} : { warehouseId: String(q(req).warehouseId) }),
            ...(q(req).q === undefined ? {} : { q: String(q(req).q) }),
            ...(q(req).missing === undefined ? {} : { missing: q(req).missing === true }),
          },
          paging(req),
        ),
      ),
    );
    app.get('/receiving/:id/charges', { schema: { ...V.chargesParams, ...routeDocs(D.charges) }, preHandler: r('inventory.view') }, async (req) =>
      ok(await svc(req).charges(callerOf(req), prm(req).id ?? '')),
    );
    app.post('/receiving/:id/charges', { schema: { ...V.chargeSchema, ...routeDocs(D.chargeAdd) }, preHandler: audWrite(aud, 'inventory.receive') }, async (req, reply) =>
      reply.code(201).send(ok(await svc(req).addCharge(callerOf(req), prm(req).id ?? '', b<{ kind: string; amountPaise: number; note?: string | null }>(req)))),
    );

    if (aud !== 'admin') return;
    const w = audWrite(aud, 'settlements.approve');
    app.post('/valuation/runs', { schema: { ...V.runSchema, ...routeDocs(D.run) }, preHandler: w }, async (req) => {
      const c = callerOf(req);
      const body = b<{ period: string; method: 'WAC' | 'FIFO' }>(req);
      return ok(await svc(req).run({ userId: c.userId, ip: c.ip, requestId: c.requestId }, body.period, body.method));
    });
    app.post('/valuation/periods/:period/review', { schema: { ...V.reviewSchema, ...routeDocs(D.review) }, preHandler: w }, async (req) =>
      ok(await svc(req).review(callerOf(req), prm(req).period ?? '', b<{ expectedVersion: number; note?: string | null }>(req))),
    );
    app.post('/valuation/periods/:period/lock', { schema: { ...V.lockSchema, ...routeDocs(D.lock) }, preHandler: w }, async (req) =>
      ok(await svc(req).lock(callerOf(req), prm(req).period ?? '', b<{ expectedVersion: number }>(req))),
    );
  };
