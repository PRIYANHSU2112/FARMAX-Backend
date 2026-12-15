import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { callerOf, rateLimit, staffOnly, staffRead } from '../../middleware/guards.js';
import { pageBody } from '../../middleware/paging.js';
import { PORTAL_DOCS, SETUP_DOCS } from './portal.docs.js';
import type { InboxSubject } from './portal.setup.js';
import * as V from './portal.validation.js';

type Q = Record<string, string | number | undefined>;
const opt = (q: Q, keys: readonly string[]) =>
  Object.fromEntries(keys.flatMap((k) => (q[k] === undefined ? [] : [[k, q[k]]])));
const pageOf = (q: Q) => ({ page: Number(q.page ?? 1), limit: Number(q.limit ?? 20) });

/** Mounted at `/admin/wms` (gateway `/v1/admin/wms`): the portal shell. */
export const portalRoutes: FastifyPluginAsync = async (app) => {
  app.get('/me', { schema: routeDocs(PORTAL_DOCS.me), preHandler: staffOnly }, async (req) =>
    ok(await req.diScope.resolve('portalService').me(callerOf(req), req.user?.roles ?? [])),
  );
  app.get<{ Querystring: { q: string } }>(
    '/search',
    {
      schema: {
        querystring: Joi.object({ q: Joi.string().trim().min(2).max(60).required() }),
        ...routeDocs(PORTAL_DOCS.search),
      },
      preHandler: [...staffRead('warehouse.view'), rateLimit('search', 60, 60)],
    },
    async (req) =>
      ok(await req.diScope.resolve('portalService').search(callerOf(req), req.query.q)),
  );
  // ── D-78 N03 / N24 / N25 / N29 ──
  const setup = (req: FastifyRequest) => req.diScope.resolve('portalSetup');
  const view = staffRead('warehouse.view');
  app.get('/approvals/inbox', { schema: { ...V.inboxQuery, ...routeDocs(SETUP_DOCS.inbox) }, preHandler: view }, async (req) => {
    const q = req.query as Q;
    return pageBody(
      await setup(req).inbox(
        callerOf(req),
        opt(q, ['warehouseId', 'status', 'subject']) as { warehouseId?: string; status?: 'PENDING'; subject?: InboxSubject },
        pageOf(q),
      ),
    );
  });
  app.get(
    '/integrations/status',
    { schema: { ...V.integrationsQuery, ...routeDocs(SETUP_DOCS.integrations) }, preHandler: view },
    async (req) => ok(await setup(req).integrations(callerOf(req), (req.query as Q).warehouseId as string | undefined)),
  );
  app.get('/audit', { schema: { ...V.auditQuery, ...routeDocs(SETUP_DOCS.audit) }, preHandler: view }, async (req) => {
    const q = req.query as Q;
    return pageBody(
      await setup(req).audit(callerOf(req), opt(q, ['warehouseId', 'from', 'to', 'entityType', 'actorId']), pageOf(q)),
    );
  });
  app.get('/settings/numbering', { schema: routeDocs(SETUP_DOCS.numbering), preHandler: view }, (req) =>
    Promise.resolve(ok(setup(req).numbering())),
  );
  app.get<{ Querystring: { code: string } }>(
    '/scan',
    {
      schema: {
        querystring: Joi.object({ code: Joi.string().trim().min(1).max(200).required() }),
        ...routeDocs(PORTAL_DOCS.scan),
      },
      preHandler: [...staffRead('warehouse.view'), rateLimit('scan', 600, 60)],
    },
    async (req) =>
      ok(await req.diScope.resolve('portalService').scan(callerOf(req), req.query.code)),
  );
};
