import { internalAuth } from '@farmx/common/middleware';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, adminWrite, callerOf, vendor, vendorCallerOf, vendorWrite } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';

import { LIQUIDATION_DOCS as D } from './liquidation.docs.js';
import type { SimulateBody } from './liquidation.service.js';
import { V } from './liquidation.validation.js';

const liq = (req: FastifyRequest) => req.diScope.resolve('liquidationService');
const d180 = (req: FastifyRequest) => req.diScope.resolve('day180Service');
type L = ReturnType<typeof liq>;
interface P {
  Params: { id: string };
}
interface Page {
  cursor?: string;
  limit: number;
}
interface Decide {
  reason?: string | null;
  expectedVersion: number;
}
interface Reject {
  reason: string;
  expectedVersion: number;
}
const PORTAL = 'vendor_portal.liquidation';
const VIEW = 'liquidation.view';
const APPROVE = 'liquidation.approve';

/** Mounted at `/vendor` (D-79 P8 #164–183): the caller's own vendor only. */
export const liquidationVendorRoutes: FastifyPluginAsync = async (app) => {
  const id = (req: FastifyRequest) => vendorCallerOf(req).vendorId;
  app.get<{ Querystring: Parameters<L['batches']>[1] }>('/liquidation/batches', { schema: { ...V.batches, ...routeDocs(D.batches) }, preHandler: vendor(PORTAL) }, async (req) =>
    paginated(await liq(req).batches(id(req), req.query)),
  );
  app.get('/liquidation/ladder', { schema: routeDocs(D.ladder), preHandler: vendor(PORTAL) }, async (req) => ok(await liq(req).ladder(id(req))));
  app.put<{ Body: Parameters<L['proposeLadder']>[1] }>('/liquidation/ladder', { schema: { ...V.ladder, ...routeDocs(D.putLadder) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.ladder', 200, () => liq(req).proposeLadder(vendorCallerOf(req), req.body)),
  );
  app.get<{ Querystring: Page & { state?: string; tool?: string } }>('/liquidation/programmes', { schema: { ...V.programmes, ...routeDocs(D.programmes) }, preHandler: vendor(PORTAL) }, async (req) =>
    paginated(await liq(req).programmes(id(req), req.query)),
  );
  app.get<P>('/liquidation/programmes/:id', { schema: { ...V.programme, ...routeDocs(D.programme) }, preHandler: vendor(PORTAL) }, async (req) => ok(await liq(req).programme(id(req), req.params.id)));
  app.post<P>('/liquidation/programmes/:id/pause', { schema: { ...V.pause, ...routeDocs(D.pause) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.pause', 200, () => liq(req).pauseResume(vendorCallerOf(req), req.params.id, 'PAUSED')),
  );
  app.post<P>('/liquidation/programmes/:id/resume', { schema: { ...V.pause, ...routeDocs(D.resume) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.resume', 200, () => liq(req).pauseResume(vendorCallerOf(req), req.params.id, 'APPROVED')),
  );
  app.post<{ Body: SimulateBody }>('/liquidation/simulate', { schema: { ...V.simulate, ...routeDocs(D.simulate) }, preHandler: vendor(PORTAL) }, async (req) => ok(await liq(req).simulate(id(req), req.body)));
  app.post<{ Body: Parameters<L['flashSale']>[1] }>('/liquidation/flash-sales', { schema: { ...V.flash, ...routeDocs(D.flash) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.flash', 201, () => liq(req).flashSale(vendorCallerOf(req), req.body)),
  );
  app.get('/liquidation/combos/suggestions', { schema: routeDocs(D.suggestions), preHandler: vendor(PORTAL) }, async (req) => ok(await liq(req).comboSuggestions(id(req))));
  app.post<{ Body: Parameters<L['combo']>[1] }>('/liquidation/combos', { schema: { ...V.combo, ...routeDocs(D.combo) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.combo', 201, () => liq(req).combo(vendorCallerOf(req), req.body)),
  );
  app.post<{ Body: Parameters<L['bxgy']>[1] }>('/liquidation/bxgy', { schema: { ...V.bxgy, ...routeDocs(D.bxgy) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.bxgy', 201, () => liq(req).bxgy(vendorCallerOf(req), req.body)),
  );
  app.post<{ Body: { districts: string[] } }>('/liquidation/territory-events/pool-preview', { schema: { ...V.pool, ...routeDocs(D.pool) }, preHandler: vendor(PORTAL) }, async (req) =>
    ok(await liq(req).poolPreview(id(req), req.body)),
  );
  app.post<{ Body: Parameters<L['territoryEvent']>[1] }>('/liquidation/territory-events', { schema: { ...V.territory, ...routeDocs(D.territory) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.territory', 201, () => liq(req).territoryEvent(vendorCallerOf(req), req.body)),
  );
  app.get('/liquidation/year-end-calendar', { schema: routeDocs(D.yearEnd), preHandler: vendor(PORTAL) }, async (req) => ok(await liq(req).yearEndCalendar(id(req))));
  app.post<{ Body: Parameters<L['yearEndSale']>[1] }>('/liquidation/year-end-sales', { schema: { ...V.yearEnd, ...routeDocs(D.yearEndSale) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.year_end', 201, () => liq(req).yearEndSale(vendorCallerOf(req), req.body)),
  );
  app.get<{ Querystring: Page }>('/liquidation/day180-decisions', { schema: { ...V.day180, ...routeDocs(D.day180) }, preHandler: vendor(PORTAL) }, async (req) =>
    paginated(await d180(req).list(id(req), req.query)),
  );
  app.get<P>('/liquidation/day180-decisions/:id', { schema: { ...V.day180One, ...routeDocs(D.day180One) }, preHandler: vendor(PORTAL) }, async (req) => ok(await d180(req).detail(id(req), req.params.id)));
  app.post<P & { Body: Parameters<ReturnType<typeof d180>['decide']>[2] }>(
    '/liquidation/day180-decisions/:id',
    { schema: { ...V.day180Decide, ...routeDocs(D.day180Decide) }, preHandler: vendorWrite(PORTAL) },
    (req, reply) => sendIdempotent(req, reply, 'liquidation.day180', 200, () => d180(req).decide(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.get<{ Querystring: { from: string; to: string } }>('/liquidation/report', { schema: { ...V.report, ...routeDocs(D.report) }, preHandler: vendor(PORTAL) }, async (req) => ok(await liq(req).report(id(req), req.query)));
};

/** Mounted at `/admin/vendors/liquidation`: approval desks (every decision by hand, with a reason where it refuses). */
export const liquidationAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: Page & { status?: string; vendorId?: string } }>('/ladder-changes', { schema: { ...V.changes, ...routeDocs(D.changes) }, preHandler: admin(VIEW) }, async (req) =>
    paginated(await liq(req).changes(req.query)),
  );
  app.get<P>('/ladder-changes/:id', { schema: { ...V.change, ...routeDocs(D.change) }, preHandler: admin(VIEW) }, async (req) => ok(await liq(req).change(req.params.id)));
  app.post<P & { Body: Decide }>('/ladder-changes/:id/approve', { schema: { ...V.approve, ...routeDocs(D.approveChange) }, preHandler: adminWrite(APPROVE) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.change_approve', 200, () => liq(req).decideChange(callerOf(req), req.params.id, true, req.body)),
  );
  app.post<P & { Body: Reject }>('/ladder-changes/:id/reject', { schema: { ...V.reject, ...routeDocs(D.rejectChange) }, preHandler: adminWrite(APPROVE) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.change_reject', 200, () => liq(req).decideChange(callerOf(req), req.params.id, false, req.body)),
  );
  app.get<{ Querystring: Page & { state?: string; vendorId?: string; tool?: string } }>('/programmes', { schema: { ...V.queue, ...routeDocs(D.queue) }, preHandler: admin(VIEW) }, async (req) =>
    paginated(await liq(req).queue(req.query)),
  );
  app.get<P>('/programmes/:id', { schema: { ...V.programme, ...routeDocs(D.adminProgramme) }, preHandler: admin(VIEW) }, async (req) => ok(await liq(req).programme(null, req.params.id)));
  app.post<P & { Body: Decide }>('/programmes/:id/approve', { schema: { ...V.approve, ...routeDocs(D.approve) }, preHandler: adminWrite(APPROVE) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.programme_approve', 200, () => liq(req).approve(callerOf(req), req.params.id, req.body)),
  );
  app.post<P & { Body: Reject }>('/programmes/:id/reject', { schema: { ...V.reject, ...routeDocs(D.reject) }, preHandler: adminWrite(APPROVE) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.programme_reject', 200, () => liq(req).reject(callerOf(req), req.params.id, req.body)),
  );
  app.post<P & { Body: Reject }>('/programmes/:id/end', { schema: { ...V.reject, ...routeDocs(D.end) }, preHandler: adminWrite(APPROVE) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.programme_end', 200, () => liq(req).end(callerOf(req), req.params.id, req.body)),
  );
  app.get<{ Querystring: Page & { status?: string; vendorId?: string } }>('/day180-decisions', { schema: { ...V.decisions, ...routeDocs(D.decisions) }, preHandler: admin(VIEW) }, async (req) =>
    paginated(await d180(req).queue(req.query)),
  );
  app.get<P>('/day180-decisions/:id', { schema: { ...V.change, ...routeDocs(D.decision) }, preHandler: admin(VIEW) }, async (req) => ok(await d180(req).get(req.params.id)));
  app.post<P & { Body: Decide }>('/day180-decisions/:id/approve', { schema: { ...V.approve, ...routeDocs(D.approveDecision) }, preHandler: adminWrite(APPROVE) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.day180_approve', 200, () => d180(req).decideStaff(callerOf(req), req.params.id, true, req.body)),
  );
  app.post<P & { Body: Reject }>('/day180-decisions/:id/reject', { schema: { ...V.reject, ...routeDocs(D.rejectDecision) }, preHandler: adminWrite(APPROVE) }, (req, reply) =>
    sendIdempotent(req, reply, 'liquidation.day180_reject', 200, () => d180(req).decideStaff(callerOf(req), req.params.id, false, req.body)),
  );
  app.post<P & { Body: { documentNo: string; reason?: string | null; expectedVersion: number } }>(
    '/day180-decisions/:id/execute',
    { schema: { ...V.execute, ...routeDocs(D.execute) }, preHandler: adminWrite(APPROVE) },
    (req, reply) => sendIdempotent(req, reply, 'liquidation.day180_execute', 200, () => d180(req).execute(callerOf(req), req.params.id, req.body)),
  );
};

/** Mounted at `/internal/liquidation` (service token, never routed by the gateway, not in Swagger): ladders for warehouse expiry views. */
export const liquidationInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.get<{ Params: { vendorId: string } }>('/ladders/:vendorId', { schema: { ...V.internalLadders, hide: true }, onRequest: [internalAuth(token)], logLevel: 'warn' }, async (req) =>
    ok(await liq(req).laddersFor(req.params.vendorId)),
  );
};
