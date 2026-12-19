import { Readable } from 'node:stream';

import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf, rateLimit } from '../../middleware/guards.js';
import { exceptionFlowDocs } from './fulfilment.exception-flow.docs.js';
import * as V from './fulfilment.exception-flow.validation.js';

type Q = Record<string, string | number | undefined>;
const q = (req: FastifyRequest) => req.query as Q;
const p = (req: FastifyRequest) => req.params as Record<string, string>;
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed view of the validated body
const b = <T>(req: FastifyRequest) => req.body as T;
const flow = (req: FastifyRequest) => req.diScope.resolve('fulfilmentExceptionFlow');
const range = (req: FastifyRequest) => ({
  from: String(q(req).from),
  to: String(q(req).to),
  ...(q(req).warehouseId === undefined ? {} : { warehouseId: String(q(req).warehouseId) }),
});

/** D-77 W15 (assign → investigate → approve / send back / cancel, escalate, rules, analysis). */
export const exceptionFlowRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = exceptionFlowDocs(aud);
    const R = audRead(aud, 'fulfilment.view');
    const M = audWrite(aud, 'fulfilment.manage');
    const A = audWrite(aud, 'inventory.exception_approve');
    const id = (req: FastifyRequest) => p(req).id ?? '';

    app.get(
      '/fulfilment/exceptions/analysis',
      { schema: { ...V.analysisQuery, ...routeDocs(D.analysis) }, preHandler: R },
      async (req) => ok(await flow(req).analysis(callerOf(req), range(req))),
    );
    app.get(
      '/fulfilment/exceptions/analysis/export.csv',
      {
        schema: { ...V.analysisQuery, ...routeDocs(D.analysisCsv) },
        preHandler: [...R, rateLimit('export', 5, 60)],
      },
      async (req, reply) =>
        reply
          .header('content-type', 'text/csv; charset=utf-8')
          .header(
            'content-disposition',
            `attachment; filename="exception-analysis-${String(q(req).from)}-${String(q(req).to)}.csv"`,
          )
          .send(Readable.from(flow(req).analysisCsv(callerOf(req), range(req)))),
    );
    app.get(
      '/fulfilment/exceptions/:id/history',
      { schema: { ...V.historyQuery, ...routeDocs(D.history) }, preHandler: R },
      async (req) =>
        ok(
          await flow(req).history(
            callerOf(req),
            id(req),
            q(req).cursor === undefined ? null : String(q(req).cursor),
            Number(q(req).limit ?? 50),
          ),
        ),
    );
    app.post(
      '/fulfilment/exceptions/:id/assign',
      { schema: { ...V.assignSchema, ...routeDocs(D.assign) }, preHandler: M },
      async (req) => ok(await flow(req).assign(callerOf(req), id(req), b(req))),
    );
    app.post(
      '/fulfilment/exceptions/:id/investigation',
      { schema: { ...V.investigateSchema, ...routeDocs(D.investigate) }, preHandler: M },
      async (req) => ok(await flow(req).investigate(callerOf(req), id(req), b(req))),
    );
    app.post(
      '/fulfilment/exceptions/:id/approve',
      { schema: { ...V.approveSchema, ...routeDocs(D.approve) }, preHandler: A },
      async (req) => ok(await flow(req).approve(callerOf(req), id(req), b(req))),
    );
    app.post(
      '/fulfilment/exceptions/:id/return',
      { schema: { ...V.reasonSchema, ...routeDocs(D.sendBack) }, preHandler: A },
      async (req) => ok(await flow(req).sendBack(callerOf(req), id(req), b(req))),
    );
    app.post(
      '/fulfilment/exceptions/:id/cancel',
      { schema: { ...V.reasonSchema, ...routeDocs(D.cancel) }, preHandler: M },
      async (req) => ok(await flow(req).cancel(callerOf(req), id(req), b(req))),
    );
    app.post(
      '/fulfilment/exceptions/:id/escalate',
      { schema: { ...V.reasonSchema, ...routeDocs(D.escalate) }, preHandler: M },
      async (req) => ok(await flow(req).escalate(callerOf(req), id(req), b(req))),
    );
    app.get(
      '/fulfilment/exception-rules',
      { schema: routeDocs(D.rules), preHandler: R },
      async (req) => ok(await flow(req).rules(callerOf(req))),
    );
    app.put(
      '/fulfilment/exception-rules/:type/:severity',
      {
        schema: { ...V.ruleSchema, ...routeDocs(D.putRule) },
        preHandler: audWrite(aud, 'warehouse.configure'),
      },
      async (req) => {
        const { type, severity } = req.params as { type: never; severity: never };
        return ok(await flow(req).putRule(callerOf(req), type, severity, b(req)));
      },
    );
  };
