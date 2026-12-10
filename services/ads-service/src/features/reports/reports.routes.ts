import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { vendor, vendorOf } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import type { Cadence } from './reports.metrics.js';
import { REPORT_DOCS } from './reports.docs.js';
import type { ExportFormat, PerformanceQuery } from './reports.service.js';
import {
  exportSchema,
  performanceSchema,
  scheduleIdSchema,
  scheduleSchema,
  schedulesPageSchema,
} from './reports.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('reportsService');
const view = vendor('vendor_ads.view');
const manage = vendor('vendor_ads.manage');

/** Mounted at `/vendor/ads` (gateway `/v1/vendor/ads`): overview, performance, exports, schedules. */
export const reportsVendorRoutes: FastifyPluginAsync = async (app) => {
  app.get('/overview', { schema: routeDocs(REPORT_DOCS.overview), preHandler: view }, async (req) =>
    ok(await svc(req).overview(vendorOf(req))),
  );
  for (const [path, docs, read] of [
    ['summary', REPORT_DOCS.summary, 'summary'],
    ['funnel', REPORT_DOCS.funnel, 'funnel'],
    ['by-territory', REPORT_DOCS.byTerritory, 'byTerritory'],
  ] as const)
    app.get<{ Querystring: PerformanceQuery }>(
      `/performance/${path}`,
      { schema: { ...performanceSchema, ...routeDocs(docs) }, preHandler: view },
      async (req) => ok(await svc(req)[read](vendorOf(req).advertiserId, req.query)),
    );
  app.get<{ Querystring: PerformanceQuery & { format: ExportFormat } }>(
    '/performance/export',
    { schema: { ...exportSchema, ...routeDocs(REPORT_DOCS.export) }, preHandler: view },
    async (req, reply) => {
      const { format, ...q } = req.query;
      const file = await svc(req).export(vendorOf(req), q, format);
      return reply
        .header('content-type', file.contentType)
        .header('content-disposition', `attachment; filename="${file.filename}"`)
        .header('cache-control', 'private, no-store')
        .send(file.body);
    },
  );
  app.get<{ Querystring: { cursor?: string; limit: number } }>(
    '/report-schedules',
    { schema: { ...schedulesPageSchema, ...routeDocs(REPORT_DOCS.schedules) }, preHandler: view },
    async (req) => paginated(await svc(req).schedules(vendorOf(req).advertiserId, req.query)),
  );
  app.post<{
    Body: { cadence: Cadence; format: ExportFormat; campaignId?: string; territoryCode?: string };
  }>(
    '/report-schedules',
    { schema: { ...scheduleSchema, ...routeDocs(REPORT_DOCS.schedule) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'report-schedule.create', 201, () =>
        svc(req).schedule(vendorOf(req), req.body),
      ),
  );
  app.delete<{ Params: { id: string } }>(
    '/report-schedules/:id',
    { schema: { ...scheduleIdSchema, ...routeDocs(REPORT_DOCS.unschedule) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'report-schedule.delete', 200, async () => {
        await svc(req).unschedule(vendorOf(req).advertiserId, req.params.id);
        return { stopped: true };
      }),
  );
};
