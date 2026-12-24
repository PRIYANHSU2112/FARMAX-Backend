import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, audWriteAny, callerOf } from '../../middleware/guards.js';
import { type Paging, pageBody } from '../../middleware/paging.js';
import { APPROVER_PERMISSIONS } from '../approvals/index.js';
import { returnsDocs } from './returns.docs.js';
import * as V from './returns.validation.js';

type Q = Record<string, string | number | undefined>;
const q = (req: FastifyRequest) => req.query as Q;
const id = (req: FastifyRequest) => (req.params as { id: string }).id;
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed view of the validated body
const b = <T>(req: FastifyRequest) => req.body as T;
const paging = (x: Q): Paging => ({
  limit: Number(x.limit ?? 20),
  ...(x.cursor === undefined ? {} : { cursor: String(x.cursor) }),
});
const pick = (x: Q, ...keys: string[]) =>
  Object.fromEntries(keys.flatMap((k) => (x[k] === undefined ? [] : [[k, String(x[k])]]))) as Record<string, string>;
const svc = (req: FastifyRequest) => req.diScope.resolve('wmsReturns');
const losses = (req: FastifyRequest) => req.diScope.resolve('lossCases');

/** D-77 W17 warehouse side on both audiences (`/wms/returns/*`, admin = GLOBAL). */
export const returnsRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = returnsDocs(aud);
    const R = audRead(aud, 'returns.view');
    const M = audWrite(aud, 'returns.manage');
    const RCV = audWrite(aud, 'inventory.receive');
    const DISP = audWriteAny(aud, ['inventory.receive', 'quality.hold_release', 'quality.hold_create']);
    // The exact approver key comes from the WRITE_OFF tier of the case (checked in the service).
    const APPROVE = audWriteAny(aud, APPROVER_PERMISSIONS);

    app.get('/returns', { schema: { ...V.listQuery, ...routeDocs(D.list) }, preHandler: R }, async (req) =>
      pageBody(await svc(req).list(callerOf(req), pick(q(req), 'warehouseId', 'status', 'type', 'q', 'from', 'to', 'reason'), paging(q(req)))),
    );
    const range = (req: FastifyRequest) => {
      const x = req.query as Record<string, string | undefined>;
      return { ...(x.from === undefined ? {} : { from: x.from }), ...(x.to === undefined ? {} : { to: x.to }) };
    };
    const whOf = (req: FastifyRequest) => (req.query as Record<string, string | undefined>).warehouseId;
    app.get('/returns/kpis', { schema: { ...V.rangeQuery, ...routeDocs(D.kpis) }, preHandler: R }, async (req) =>
      ok(await svc(req).kpis(callerOf(req), whOf(req), range(req))),
    );
    app.get('/returns/analytics', { schema: { ...V.rangeQuery, ...routeDocs(D.analytics) }, preHandler: R }, async (req) =>
      ok(await svc(req).analytics(callerOf(req), whOf(req), range(req))),
    );

    // ── D-84 loss cases ──
    app.get('/returns/losses', { schema: { ...V.lossList, ...routeDocs(D.losses) }, preHandler: R }, async (req) =>
      pageBody(await losses(req).list(callerOf(req), pick(q(req), 'warehouseId', 'status', 'q'), paging(q(req)))),
    );
    app.get('/returns/losses/:id', { schema: { ...V.idParam, ...routeDocs(D.loss) }, preHandler: R }, async (req) =>
      ok(await losses(req).get(callerOf(req), id(req))),
    );
    app.post('/returns/losses/:id/submit', { schema: { ...V.lossSubmit, ...routeDocs(D.lossSubmit) }, preHandler: M }, async (req) =>
      ok(await losses(req).submit(callerOf(req), id(req), b(req))),
    );
    app.post('/returns/losses/:id/confirm', { schema: { ...V.lossConfirm, ...routeDocs(D.lossConfirm) }, preHandler: APPROVE }, async (req) =>
      ok(await losses(req).confirm(callerOf(req), id(req), b(req))),
    );
    app.post('/returns/losses/:id/reject', { schema: { ...V.withReason, ...routeDocs(D.lossReject) }, preHandler: APPROVE }, async (req) =>
      ok(await losses(req).reject(callerOf(req), id(req), b(req))),
    );
    app.post('/returns/losses/:id/found', { schema: { ...V.lossFound, ...routeDocs(D.lossFound) }, preHandler: RCV }, async (req) =>
      ok(await losses(req).found(callerOf(req), id(req), b(req))),
    );

    app.get('/returns/:id', { schema: { ...V.idParam, ...routeDocs(D.detail) }, preHandler: R }, async (req) =>
      ok(await svc(req).get(callerOf(req), id(req))),
    );
    app.post('/returns/:id/pickup', { schema: { ...V.pickupSchedule, ...routeDocs(D.pickup) }, preHandler: M }, async (req) =>
      ok(await svc(req).schedulePickup(callerOf(req), id(req), b(req))),
    );
    app.post('/returns/:id/picked-up', { schema: { ...V.versioned, ...routeDocs(D.pickedUp) }, preHandler: M }, async (req) =>
      ok(await svc(req).pickedUp(callerOf(req), id(req), b(req))),
    );
    app.post('/returns/:id/pickup-failed', { schema: { ...V.withReason, ...routeDocs(D.pickupFail) }, preHandler: M }, async (req) =>
      ok(await svc(req).pickupFailed(callerOf(req), id(req), b(req))),
    );
    app.post('/returns/:id/cancel', { schema: { ...V.withReason, ...routeDocs(D.cancel) }, preHandler: M }, async (req) =>
      ok(await svc(req).cancel(callerOf(req), id(req), b(req))),
    );
    app.post('/returns/:id/receive', { schema: { ...V.receive, ...routeDocs(D.receive) }, preHandler: RCV }, async (req) =>
      ok(await svc(req).receive(callerOf(req), id(req), b(req))),
    );
    app.post('/returns/:id/inspect', { schema: { ...V.inspect, ...routeDocs(D.inspect) }, preHandler: RCV }, async (req) =>
      ok(await svc(req).inspect(callerOf(req), id(req), b(req))),
    );
    app.post('/returns/:id/disposition', { schema: { ...V.disposition, ...routeDocs(D.disposition) }, preHandler: DISP }, async (req) =>
      ok(await svc(req).disposition(callerOf(req), id(req), b(req))),
    );
  };
