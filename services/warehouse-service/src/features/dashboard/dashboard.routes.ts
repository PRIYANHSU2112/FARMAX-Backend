import { Readable } from 'node:stream';

import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf, rateLimit } from '../../middleware/guards.js';
import { pageBody } from '../../middleware/paging.js';
import { dashboardDocs } from './dashboard.docs.js';
import type { Cached, SlaTargets } from './dashboard.service.js';
import * as V from './dashboard.validation.js';

type Q = Record<string, string | number | undefined>;
const dash = (req: FastifyRequest) => req.diScope.resolve('dashboardService');
const alerts = (req: FastifyRequest) => req.diScope.resolve('dashboardAlerts');
const q = (req: FastifyRequest) => req.query as Q;
const opt = (v: Q[string]) => (v === undefined ? undefined : String(v));
const wh = (req: FastifyRequest) => opt(q(req).warehouseId);
const range = (req: FastifyRequest) => ({ ...(q(req).from === undefined ? {} : { from: String(q(req).from) }), ...(q(req).to === undefined ? {} : { to: String(q(req).to) }) });
const inm = (req: FastifyRequest): string | undefined => {
  const h: unknown = req.headers['if-none-match'];
  return typeof h === 'string' ? h : undefined;
};
const strip = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
/** ETag'd read: 304 when unchanged, else `{ success, data }` with the ETag. */
const sendCached = (reply: FastifyReply, r: Cached<unknown>) => {
  if (r.etag !== null) void reply.header('etag', r.etag).header('cache-control', 'private, no-cache');
  if (r.notModified) return reply.code(304).send();
  return reply.send(ok(r.body));
};
const alertFilter = (req: FastifyRequest) =>
  strip({ warehouseId: wh(req), status: opt(q(req).status), type: opt(q(req).type), severity: opt(q(req).severity), from: opt(q(req).from), to: opt(q(req).to) });

/** D-74 W1 dashboards (`/dashboard/*`) and alerts (`/alerts*`); panel `/wms` + admin `/admin/wms`. */
export const dashboardRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = dashboardDocs(aud);
    const r = audRead(aud, 'inventory.view');
    const ack = audWrite(aud, 'inventory.exception_raise');
    const configure = audWrite(aud, 'inventory.configure');
    const exportGuard = [...r, rateLimit('export', 5, 60)];

    app.get('/dashboard/kpis', { schema: { ...V.rangeQuery, ...routeDocs(D.kpis) }, preHandler: r }, async (req, reply) =>
      sendCached(reply, await dash(req).kpis(callerOf(req), wh(req), range(req), inm(req))),
    );
    app.get('/dashboard/category-movement', { schema: { ...V.rangeQuery, ...routeDocs(D.categoryMovement) }, preHandler: r }, async (req, reply) =>
      sendCached(reply, await dash(req).categoryMovement(callerOf(req), wh(req), range(req), inm(req))),
    );
    app.get('/dashboard/movement-trend', { schema: { ...V.trendQuery, ...routeDocs(D.trend) }, preHandler: r }, async (req, reply) =>
      sendCached(
        reply,
        await dash(req).movementTrend(
          callerOf(req),
          wh(req),
          { ...range(req), ...((req.query as { variantId?: string }).variantId === undefined ? {} : { variantId: (req.query as { variantId: string }).variantId }) },
          inm(req),
        ),
      ),
    );
    app.get('/dashboard/velocity', { schema: { ...V.whQuery, ...routeDocs(D.velocity) }, preHandler: r }, async (req, reply) =>
      sendCached(reply, await dash(req).velocity(callerOf(req), wh(req), inm(req))),
    );
    app.get('/dashboard/actions', { schema: { ...V.whQuery, ...routeDocs(D.actions) }, preHandler: r }, async (req, reply) =>
      sendCached(reply, await dash(req).actions(callerOf(req), wh(req), inm(req))),
    );
    app.get('/dashboard/top-movers', { schema: { ...V.moversQuery, ...routeDocs(D.topMovers) }, preHandler: r }, async (req, reply) =>
      sendCached(reply, await dash(req).topMovers(callerOf(req), wh(req), { limit: Number(q(req).limit) }, inm(req))),
    );
    app.get('/dashboard/ops-cards', { schema: { ...V.whQuery, ...routeDocs(D.opsCards) }, preHandler: r }, async (req, reply) =>
      sendCached(reply, await dash(req).opsCards(callerOf(req), wh(req), inm(req))),
    );
    app.get('/dashboard/today-activity', { schema: { ...V.whQuery, ...routeDocs(D.todayActivity) }, preHandler: r }, async (req, reply) =>
      sendCached(reply, await dash(req).todayActivity(callerOf(req), wh(req), inm(req))),
    );
    app.get('/dashboard/sla', { schema: { ...V.rangeQuery, ...routeDocs(D.sla) }, preHandler: r }, async (req, reply) =>
      sendCached(reply, await dash(req).sla(callerOf(req), wh(req), range(req), inm(req))),
    );
    app.get('/dashboard/sla/breaches', { schema: { ...V.rangeQuery, ...routeDocs(D.slaBreaches) }, preHandler: r }, async (req, reply) =>
      sendCached(reply, await dash(req).slaBreaches(callerOf(req), wh(req), range(req), inm(req))),
    );
    app.get('/dashboard/sla/targets', { schema: { ...V.whQuery, ...routeDocs(D.slaTargets) }, preHandler: r }, async (req) => ok(await dash(req).slaTargets(wh(req))));
    app.put('/dashboard/sla/targets', { schema: { ...V.slaTargets, ...routeDocs(D.setSlaTargets) }, preHandler: configure }, async (req) =>
      ok(await dash(req).setSlaTargets(callerOf(req), req.body as Partial<SlaTargets>)),
    );

    // ── alerts (01.09) ──
    app.get('/alerts', { schema: { ...V.alertsQuery, ...routeDocs(D.alerts) }, preHandler: r }, async (req) =>
      pageBody(await alerts(req).list(callerOf(req), { ...alertFilter(req), limit: Number(q(req).limit), ...strip({ cursor: opt(q(req).cursor) }) })),
    );
    app.get('/alerts/counts', { schema: { ...V.whQuery, ...routeDocs(D.alertCounts) }, preHandler: r }, async (req) => ok(await alerts(req).counts(callerOf(req), wh(req))));
    app.get('/alerts/export.csv', { schema: { ...V.alertsCsvQuery, ...routeDocs(D.alertsCsv) }, preHandler: exportGuard }, async (req, reply) =>
      reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="alerts-${new Date().toISOString().slice(0, 10)}.csv"`)
        .send(Readable.from(alerts(req).exportCsv(callerOf(req), alertFilter(req)))),
    );
    app.post('/alerts/:id/acknowledge', { schema: { ...V.alertId, ...routeDocs(D.acknowledge) }, preHandler: ack }, async (req) =>
      ok(await alerts(req).acknowledge(callerOf(req), (req.params as { id: string }).id)),
    );
  };
