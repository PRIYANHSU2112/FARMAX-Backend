import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import { NotFoundError } from '@farmx/common/errors';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { type Audience, audRead, audWrite, callerOf, rateLimit } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { handoverDocs, trackDocs } from './fulfilment.handover.docs.js';
import * as V from './fulfilment.handover.validation.js';

const p = (req: FastifyRequest) => req.params as Record<string, string>;
const svc = (req: FastifyRequest) => req.diScope.resolve('fulfilmentHandover');

/** D-75 P4 handover (W11.05 / W11.10 / W11.13) — both audiences. Mounted inside fulfilmentRoutes. */
export const handoverRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = handoverDocs(aud);
    const R = audRead(aud, 'fulfilment.view');
    const W = audWrite(aud, 'logistics.dispatch_assign');

    app.post(
      '/fulfilment/shipments/:id/documents',
      { schema: { ...V.addDocument, ...routeDocs(D.addDocument) }, preHandler: W },
      async (req, reply) =>
        sendIdempotent(req, reply, 'fulfilment.document-add', 201, () =>
          svc(req).addDocument(callerOf(req), p(req).id ?? '', req.body as never),
        ),
    );
    app.post(
      '/fulfilment/shipments/:id/irn',
      { schema: { ...V.enterIrn, ...routeDocs(D.enterIrn) }, preHandler: W },
      async (req) => ok(await svc(req).enterIrn(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.post(
      '/fulfilment/shipments/:id/documents/:docId/cancel',
      { schema: { ...V.cancelDocument, ...routeDocs(D.cancelDocument) }, preHandler: W },
      async (req) =>
        ok(
          await svc(req).cancelDocument(
            callerOf(req),
            p(req).id ?? '',
            p(req).docId ?? '',
            (req.body as { reason: string }).reason,
          ),
        ),
    );
    app.get(
      '/fulfilment/shipments/:id/delivery-attempts',
      { schema: { ...V.idParams, ...routeDocs(D.attempts) }, preHandler: R },
      async (req) => ok(await svc(req).attempts(callerOf(req), p(req).id ?? '')),
    );
    app.get(
      '/fulfilment/shipments/:id/tracking-link',
      { schema: { ...V.idParams, ...routeDocs(D.link) }, preHandler: R },
      async (req) => ok(await svc(req).linkState(callerOf(req), p(req).id ?? '')),
    );
    app.post(
      '/fulfilment/shipments/:id/tracking-link',
      { schema: { ...V.idParams, ...routeDocs(D.rotate) }, preHandler: W },
      async (req) => ok(await svc(req).rotate(callerOf(req), p(req).id ?? '')),
    );
    app.post(
      '/fulfilment/shipments/:id/notify',
      { schema: { ...V.notify, ...routeDocs(D.notify) }, preHandler: W },
      async (req) => ok(await svc(req).notify(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.get(
      '/fulfilment/shipments/:id/notifications',
      { schema: { ...V.idParams, ...routeDocs(D.notifications) }, preHandler: R },
      async (req) => ok(await svc(req).notifications(callerOf(req), p(req).id ?? '')),
    );
  };

/**
 * `GET /v1/public/track/:token` (gateway allowlist, peer IP forwarded): the token is the
 * credential. Logged by route pattern only (the request logger never sees the raw path here).
 */
export const trackRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/:token',
    {
      schema: { ...V.trackParams, ...routeDocs(trackDocs) },
      preHandler: [rateLimit('track', 30, 60)],
      logLevel: 'warn',
    },
    async (req) => ok(await svc(req).track(p(req).token ?? '')),
  );
};

/**
 * `/internal/wms/shipments/:id/tracking-link` for notification-service (service token; never
 * routed by the gateway; not in Swagger): the URL filled into the SMS at send time. 404 = no live link.
 */
export const handoverInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.get(
    '/shipments/:id/tracking-link',
    {
      schema: { hide: true, params: Joi.object({ id: Joi.string().guid().required() }) },
      onRequest: [internalAuth(token)],
      logLevel: 'warn',
    },
    async (req) => {
      const l = await svc(req).internalLink(p(req).id ?? '');
      if (l === null) throw new NotFoundError('Tracking link');
      return ok(l);
    },
  );
};
