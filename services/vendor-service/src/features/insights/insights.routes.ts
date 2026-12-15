import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import { vendor, vendorCallerOf, vendorWrite } from '../../middleware/guards.js';
import { idParams } from '../../middleware/http.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { INSIGHTS_DOCS as D } from './insights.docs.js';
import type { Frequency } from './insights.rules.js';
import * as V from './insights.validation.js';

const REPORTS = 'vendor_portal.reports';
const VIEW = 'vendor_portal.view';
const home = (req: FastifyRequest) => req.diScope.resolve('homeService');
const demand = (req: FastifyRequest) => req.diScope.resolve('demandService');
const reports = (req: FastifyRequest) => req.diScope.resolve('reportsService');

interface Page {
  cursor?: string;
  limit: number;
}
interface ScheduleBody {
  reportKey: string;
  frequency: Frequency;
  format: 'XLSX' | 'PDF';
  recipients: string[];
}

const sendFile = (reply: FastifyReply, f: { body: Buffer; mime: string; fileName: string }) =>
  reply
    .header('content-type', f.mime)
    .header('content-disposition', `attachment; filename="${f.fileName.replace(/[^\w.-]/g, '_')}"`)
    .header('cache-control', 'private, no-store')
    .send(f.body);

/** Mounted at `/vendor` (D-79 P10 #15, #36, #91–97, #101–107): the caller's own vendor only. */
export const insightsVendorRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { q: string } }>('/search', { schema: { ...V.searchSchema, ...routeDocs(D.search) }, preHandler: vendor(VIEW) }, async (req) =>
    ok(await home(req).search(vendorCallerOf(req), req.query.q)),
  );
  app.get<{ Querystring: { from?: string; to?: string } }>('/dashboard', { schema: { ...V.dashboardSchema, ...routeDocs(D.dashboard) }, preHandler: vendor(VIEW) }, async (req) =>
    ok(await home(req).dashboard(vendorCallerOf(req), req.query)),
  );

  // ── demand ──
  app.get<{ Querystring: Page & { q?: string } }>('/demand/skus', { schema: { ...V.skusSchema, ...routeDocs(D.skus) }, preHandler: vendor(REPORTS) }, async (req) =>
    paginated(await demand(req).skus(vendorCallerOf(req).vendorId, req.query)),
  );
  app.get<{ Params: { sku: string } }>('/demand/skus/:sku/forecast', { schema: { ...V.skuParams, ...routeDocs(D.forecast) }, preHandler: vendor(REPORTS) }, async (req) =>
    ok(await demand(req).forecast(vendorCallerOf(req).vendorId, req.params.sku)),
  );
  app.get<{ Params: { sku: string } }>('/demand/skus/:sku/territory-offtake', { schema: { ...V.skuParams, ...routeDocs(D.territory) }, preHandler: vendor(REPORTS) }, async (req) =>
    ok(await demand(req).territoryOfftake(vendorCallerOf(req).vendorId, req.params.sku)),
  );
  app.get<{ Params: { sku: string } }>('/demand/skus/:sku/seasonal-index', { schema: { ...V.skuParams, ...routeDocs(D.seasonal) }, preHandler: vendor(REPORTS) }, async (req) =>
    ok(await demand(req).seasonalIndex(vendorCallerOf(req).vendorId, req.params.sku)),
  );
  app.get<{ Querystring: Page & { status?: string } }>('/demand/replenishment-suggestions', { schema: { ...V.suggestionsSchema, ...routeDocs(D.suggestions) }, preHandler: vendor(REPORTS) }, async (req) =>
    paginated(await demand(req).suggestions(vendorCallerOf(req).vendorId, req.query)),
  );
  app.post<{ Params: { id: string } }>('/demand/replenishment-suggestions/:id/accept', { schema: { ...idParams, ...routeDocs(D.accept) }, preHandler: vendorWrite(REPORTS) }, (req, reply) =>
    sendIdempotent(req, reply, 'demand.suggestion_accept', 200, () => demand(req).accept(vendorCallerOf(req), req.params.id)),
  );
  app.post<{ Params: { id: string }; Body: { reason: string } }>('/demand/replenishment-suggestions/:id/reject', { schema: { ...V.rejectSchema, ...routeDocs(D.reject) }, preHandler: vendorWrite(REPORTS) }, (req, reply) =>
    sendIdempotent(req, reply, 'demand.suggestion_reject', 200, () => demand(req).reject(vendorCallerOf(req), req.params.id, req.body.reason)),
  );

  // ── reports ──
  app.get('/reports', { schema: routeDocs(D.reports), preHandler: vendor(REPORTS) }, async (req) => ok(await reports(req).catalogue(vendorCallerOf(req))));
  app.get('/reports/schedules', { schema: routeDocs(D.schedules), preHandler: vendor(REPORTS) }, async (req) => ok(await reports(req).schedules(vendorCallerOf(req))));
  app.post<{ Body: ScheduleBody }>('/reports/schedules', { schema: { ...V.createScheduleSchema, ...routeDocs(D.createSchedule) }, preHandler: vendorWrite(REPORTS) }, (req, reply) =>
    sendIdempotent(req, reply, 'reports.schedule_create', 201, () => reports(req).createSchedule(vendorCallerOf(req), req.body)),
  );
  app.patch<{ Params: { id: string }; Body: Partial<ScheduleBody> & { expectedVersion?: number } }>(
    '/reports/schedules/:id',
    { schema: { ...V.updateScheduleSchema, ...routeDocs(D.updateSchedule) }, preHandler: vendorWrite(REPORTS) },
    async (req) => ok(await reports(req).updateSchedule(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.delete<{ Params: { id: string } }>('/reports/schedules/:id', { schema: { ...idParams, ...routeDocs(D.deleteSchedule) }, preHandler: vendorWrite(REPORTS) }, async (req) =>
    ok(await reports(req).deleteSchedule(vendorCallerOf(req), req.params.id)),
  );
  app.post<{ Params: { reportKey: string }; Body: { format: 'XLSX' | 'PDF'; from?: string; to?: string; month?: string } }>(
    '/reports/:reportKey/export',
    { schema: { ...V.exportSchema, ...routeDocs(D.export) }, preHandler: vendorWrite(REPORTS) },
    (req, reply) => sendIdempotent(req, reply, 'reports.export', 201, () => reports(req).export(vendorCallerOf(req), req.params.reportKey, req.body)),
  );
  app.get<{ Params: { jobId: string } }>('/reports/exports/:jobId', { schema: { ...V.jobParams, ...routeDocs(D.job) }, preHandler: vendor(REPORTS) }, async (req) =>
    ok(await reports(req).status(vendorCallerOf(req), req.params.jobId)),
  );
  app.get<{ Params: { jobId: string } }>('/reports/exports/:jobId/download', { schema: { ...V.jobParams, ...routeDocs(D.download) }, preHandler: vendor(REPORTS) }, async (req, reply) =>
    sendFile(reply, await reports(req).download(vendorCallerOf(req), req.params.jobId)),
  );
};
