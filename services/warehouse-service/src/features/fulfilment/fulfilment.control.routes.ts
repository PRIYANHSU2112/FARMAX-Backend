import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { controlDocs } from './fulfilment.control.docs.js';
import type { OpsTab } from './fulfilment.control.js';
import * as V from './fulfilment.control.validation.js';

type Q = Record<string, string | number | undefined>;
const q = (req: FastifyRequest) => req.query as Q;
const p = (req: FastifyRequest) => req.params as Record<string, string>;
const str = (v: string | number | undefined) => (v === undefined ? undefined : String(v));
const control = (req: FastifyRequest) => req.diScope.resolve('fulfilmentControl');
const invoices = (req: FastifyRequest) => req.diScope.resolve('fulfilmentInvoices');

/** D-75 fulfilment control (05) — both audiences. Mounted inside fulfilmentRoutes. */
export const controlRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = controlDocs(aud);
    const R = audRead(aud, 'fulfilment.view');
    const W = audWrite(aud, 'fulfilment.manage');

    app.get(
      '/fulfilment/control/summary',
      { schema: { ...V.summaryQuery, ...routeDocs(D.summary) }, preHandler: R },
      async (req) =>
        ok(
          await control(req).summary(callerOf(req), {
            warehouseId: str(q(req).warehouseId),
            from: str(q(req).from),
            to: str(q(req).to),
          }),
        ),
    );
    app.get(
      '/fulfilment/orders/:orderId/allocation',
      { schema: { ...V.orderParams, ...routeDocs(D.allocation) }, preHandler: R },
      async (req) => ok(await control(req).allocationView(callerOf(req), p(req).orderId ?? '')),
    );
    app.get(
      '/fulfilment/shipments/:id/documents',
      { schema: { ...V.idParams, ...routeDocs(D.documents) }, preHandler: R },
      async (req) => ok(await invoices(req).documents(callerOf(req), p(req).id ?? '')),
    );
    app.post(
      '/fulfilment/shipments/:id/invoice',
      { schema: { ...V.idParams, ...routeDocs(D.invoice) }, preHandler: W },
      async (req) => ok(await invoices(req).retry(callerOf(req), p(req).id ?? '')),
    );
    app.get(
      '/fulfilment/shipments/:id/pick-plan',
      { schema: { ...V.idParams, ...routeDocs(D.pickPlan) }, preHandler: R },
      async (req) => ok(await control(req).pickPlan(callerOf(req), p(req).id ?? '')),
    );
    app.post(
      '/fulfilment/shipments/:id/assign',
      { schema: { ...V.assignSchema, ...routeDocs(D.assign) }, preHandler: W },
      async (req, reply) =>
        sendIdempotent(req, reply, 'fulfilment.confirm-assign', 200, () =>
          control(req).confirmAssign(callerOf(req), p(req).id ?? '', req.body ?? {}),
        ),
    );
    app.get(
      '/fulfilment/ops/orders',
      { schema: { ...V.opsQuery, ...routeDocs(D.opsOrders) }, preHandler: R },
      async (req) => {
        const r = await control(req).opsOrders(callerOf(req), {
          warehouseId: str(q(req).warehouseId),
          tab: (str(q(req).tab) ?? 'all') as OpsTab,
          limit: Number(q(req).limit ?? 20),
          ...(q(req).cursor === undefined ? {} : { cursor: String(q(req).cursor) }),
        });
        return {
          success: true as const,
          data: r.page.items,
          meta: {
            nextCursor: r.page.nextCursor,
            limit: r.page.limit,
            counts: r.counts,
            highValuePaise: r.highValuePaise,
          },
        };
      },
    );
  };
