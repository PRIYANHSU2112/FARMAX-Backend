import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, callerOf, globalWrite, rateLimit } from '../../middleware/guards.js';
import { idempotencyKeyOf } from '../../middleware/http.js';
import { releaseDocs } from './release.docs.js';
import { recallsDocs } from './release.recalls.docs.js';
import type { DecisionInput, DecisionListQuery } from './release.types.js';
import * as V from './release.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('releaseService');
const recalls = (req: FastifyRequest) => req.diScope.resolve('recallsService');
interface Id {
  Params: { id: string };
}

/**
 * W16.07 on both panels. The decision route checks the kind's permission in the service
 * (RELEASE / RECALL need GLOBAL keys; QUARANTINE `quality.hold_create`).
 */
export const releaseRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = releaseDocs(aud);
    const read = audRead(aud, 'quality.view');
    const write = [...read, rateLimit('write', 60, 60)];

    app.get<{ Params: { batchId: string } }>(
      '/batches/:batchId/release-check',
      { schema: { ...V.releaseCheckSchema, ...routeDocs(D.releaseCheck) }, preHandler: read },
      async (req) => ok(await svc(req).releaseCheck(req.params.batchId)),
    );
    app.post<{ Params: { batchId: string }; Body: DecisionInput }>(
      '/batches/:batchId/decisions',
      { schema: { ...V.decideSchema, ...routeDocs(D.decide) }, preHandler: write },
      async (req, reply) =>
        reply
          .code(201)
          .send(
            ok(
              await svc(req).decide(
                callerOf(req),
                req.params.batchId,
                req.body,
                idempotencyKeyOf(req),
              ),
            ),
          ),
    );
    app.get<{ Params: { batchId: string } }>(
      '/batches/:batchId/decisions',
      { schema: { ...V.decisionsListSchema, ...routeDocs(D.list) }, preHandler: read },
      async (req) => ok(await svc(req).list(req.params.batchId)),
    );
    if (aud === 'admin')
      app.get<{ Querystring: DecisionListQuery }>(
        '/decisions',
        { schema: { ...V.decisionSearchSchema, ...routeDocs(D.search) }, preHandler: read },
        async (req) => paginated(await svc(req).search(req.query)),
      );
    app.get<{ Params: { id: string } }>(
      '/decisions/:id',
      { schema: { ...V.decisionSchema, ...routeDocs(D.get) }, preHandler: read },
      async (req) => ok(await svc(req).get(req.params.id)),
    );
    app.post<{ Params: { id: string } }>(
      '/decisions/:id/retry',
      { schema: { ...V.decisionSchema, ...routeDocs(D.retry) }, preHandler: write },
      async (req) => ok(await svc(req).retry(callerOf(req), req.params.id)),
    );

    // ── D-77 W14.06 / W14.11 recall cases: GLOBAL on both panels (a batch spans warehouses) ──
    const R = recallsDocs(aud);
    const gRead = audRead('admin', 'quality.view');
    const initiate = globalWrite('quality.recall_initiate');
    app.get<{ Querystring: { status?: string; batchId?: string; cursor?: string; limit: number } }>(
      '/recalls',
      { schema: { ...V.recallsQuery, ...routeDocs(R.list) }, preHandler: gRead },
      async (req) => paginated(await recalls(req).list(req.query)),
    );
    app.post<{ Body: { batchId: string; reason: string; evidence?: string[] } }>(
      '/recalls',
      { schema: { ...V.recallCreate, ...routeDocs(R.open) }, preHandler: initiate },
      async (req, reply) => reply.code(201).send(ok(await recalls(req).open(callerOf(req), req.body))),
    );
    app.get<Id>('/recalls/:id', { schema: { ...V.recallId, ...routeDocs(R.get) }, preHandler: gRead }, async (req) =>
      ok(await recalls(req).get(req.params.id)),
    );
    app.get<Id>('/recalls/:id/trace', { schema: { ...V.recallId, ...routeDocs(R.trace) }, preHandler: gRead }, async (req) =>
      ok(await recalls(req).trace(req.params.id)),
    );
    app.get<Id>('/recalls/:id/notices', { schema: { ...V.recallId, ...routeDocs(R.notices) }, preHandler: gRead }, async (req) =>
      ok(await recalls(req).notices(req.params.id)),
    );
    app.get<Id>(
      '/recalls/:id/report.csv',
      { schema: { ...V.recallId, ...routeDocs(R.report) }, preHandler: [...gRead, rateLimit('export', 5, 60)] },
      async (req, reply) => {
        const f = await recalls(req).reportCsv(req.params.id);
        return reply
          .header('content-type', 'text/csv; charset=utf-8')
          .header('content-disposition', `attachment; filename="${f.fileName}"`)
          .send(f.body);
      },
    );
    app.post<Id & { Body: { expectedVersion: number; note?: string } }>(
      '/recalls/:id/close',
      { schema: { ...V.recallClose, ...routeDocs(R.close) }, preHandler: initiate },
      async (req) => ok(await recalls(req).close(callerOf(req), req.params.id, req.body)),
    );
    app.post<Id>(
      '/recalls/:id/notices/resend',
      { schema: { ...V.recallId, ...routeDocs(R.resend) }, preHandler: initiate },
      async (req) => ok(await recalls(req).resend(callerOf(req), req.params.id)),
    );
    if (aud === 'admin') {
      const decide = globalWrite('quality.recall_approve');
      app.post<Id & { Body: { expectedVersion: number; note?: string } }>(
        '/recalls/:id/approve',
        { schema: { ...V.recallApprove, ...routeDocs(R.approve) }, preHandler: decide },
        async (req) => ok(await recalls(req).approve(callerOf(req), req.params.id, req.body)),
      );
      app.post<Id & { Body: { expectedVersion: number; reason: string } }>(
        '/recalls/:id/reject',
        { schema: { ...V.recallReason, ...routeDocs(R.reject) }, preHandler: decide },
        async (req) => ok(await recalls(req).reject(callerOf(req), req.params.id, req.body)),
      );
    }
  };
