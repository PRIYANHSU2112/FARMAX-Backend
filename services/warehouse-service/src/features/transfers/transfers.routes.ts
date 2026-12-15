import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audScan, audWrite, callerOf } from '../../middleware/guards.js';
import { type Paging, pageBody } from '../../middleware/paging.js';
import type { ClaimLineInput } from './transfers.claims.js';
import { transfersDocs } from './transfers.docs.js';
import type { LaneInput } from './transfers.replenishment.js';
import * as V from './transfers.validation.js';

type Q = Record<string, string | number | boolean | undefined>;
const q = (req: FastifyRequest) => req.query as Q;
const id = (req: FastifyRequest) => (req.params as { id: string }).id;
const docId = (req: FastifyRequest) => (req.params as { docId: string }).docId;
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed view of the validated body
const b = <T>(req: FastifyRequest) => req.body as T;
const paging = (x: Q): Paging => ({
  limit: Number(x.limit ?? 20),
  ...(x.cursor === undefined ? {} : { cursor: String(x.cursor) }),
});
const str = (x: Q, k: string) => (x[k] === undefined ? {} : { [k]: String(x[k]) });
const svc = (req: FastifyRequest) => req.diScope.resolve('transfersService');
const docs = (req: FastifyRequest) => req.diScope.resolve('transferDocuments');
const claims = (req: FastifyRequest) => req.diScope.resolve('transferClaims');
const engine = (req: FastifyRequest) => req.diScope.resolve('transferReplenishment');

/** D-77 W12 / W21.08 (both audiences; claim decisions are admin-panel only, GLOBAL tier). */
export const transfersRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = transfersDocs(aud);
    const R = audRead(aud, 'inventory.view');
    const T = audWrite(aud, 'inventory.transfer');
    const RC = audWrite(aud, 'inventory.receive');
    const CFG = audWrite(aud, 'warehouse.configure');
    const RQ = audWrite(aud, 'inventory.restock_request');

    // ── transfers ──
    const range = (req: FastifyRequest) => ({
      ...(q(req).from === undefined ? {} : { from: String(q(req).from) }),
      ...(q(req).to === undefined ? {} : { to: String(q(req).to) }),
    });
    const whOf = (req: FastifyRequest) => (q(req).warehouseId === undefined ? undefined : String(q(req).warehouseId));
    app.get('/stock/transfers/kpis', { schema: { ...V.kpisQuery, ...routeDocs(D.kpis) }, preHandler: R }, async (req) =>
      ok(await svc(req).kpis(callerOf(req), whOf(req), range(req))),
    );
    app.get('/stock/transfers/analytics', { schema: { ...V.kpisQuery, ...routeDocs(D.analytics) }, preHandler: R }, async (req) =>
      ok(await svc(req).analytics(callerOf(req), whOf(req), range(req))),
    );
    app.get('/stock/transfers/preview', { schema: { ...V.previewQuery, ...routeDocs(D.preview) }, preHandler: R }, async (req) =>
      ok(await svc(req).preview(callerOf(req), req.query as { sourceWarehouseId: string; destWarehouseId: string; variantId: string })),
    );
    app.post(
      '/stock/transfers/:id/scan/out',
      { schema: { ...V.scanSchema, ...routeDocs(D.scanOutUnit) }, preHandler: audScan(aud, 'inventory.transfer') },
      async (req) => ok(await svc(req).scan(callerOf(req), id(req), { ...b<{ code: string; qty?: number }>(req), stage: 'OUT' })),
    );
    app.post(
      '/stock/transfers/:id/scan/in',
      { schema: { ...V.scanSchema, ...routeDocs(D.scanInUnit) }, preHandler: audScan(aud, 'inventory.receive') },
      async (req) => ok(await svc(req).scan(callerOf(req), id(req), { ...b<{ code: string; qty?: number }>(req), stage: 'IN' })),
    );
    app.post('/stock/transfers/:id/scan-out', { schema: { ...V.scanOutSchema, ...routeDocs(D.scanOut) }, preHandler: T }, async (req) =>
      ok(await svc(req).scanOut(callerOf(req), id(req), b(req))),
    );
    app.post('/stock/transfers/:id/cancel', { schema: { ...V.cancelSchema, ...routeDocs(D.cancel) }, preHandler: T }, async (req) =>
      ok(await svc(req).cancel(callerOf(req), id(req), b(req))),
    );
    app.post('/stock/transfers/:id/complete', { schema: { ...V.completeSchema, ...routeDocs(D.complete) }, preHandler: RC }, async (req) =>
      ok(await svc(req).complete(callerOf(req), id(req), b(req))),
    );
    app.get('/stock/transfers/:id/timeline', { schema: { ...V.idParam, ...routeDocs(D.timeline) }, preHandler: R }, async (req) =>
      ok(await svc(req).timeline(callerOf(req), id(req))),
    );

    // ── documents ──
    app.get('/stock/transfers/:id/documents', { schema: { ...V.docsList, ...routeDocs(D.docs) }, preHandler: R }, async (req) =>
      ok(await docs(req).list(callerOf(req), id(req))),
    );
    app.post('/stock/transfers/:id/documents', { schema: { ...V.docIssue, ...routeDocs(D.docIssue) }, preHandler: T }, async (req, reply) =>
      reply.code(201).send(ok(await docs(req).issue(callerOf(req), id(req)))),
    );
    app.get('/stock/transfers/:id/documents/:docId/pdf', { schema: { ...V.docOne, ...routeDocs(D.docPdf) }, preHandler: R }, async (req, reply) => {
      const pdf = await docs(req).pdf(callerOf(req), id(req), docId(req));
      return reply
        .header('content-type', 'application/pdf')
        .header('content-disposition', `inline; filename="${pdf.fileName}"`)
        .header('cache-control', 'private, max-age=60')
        .send(pdf.body);
    });
    app.post('/stock/transfers/:id/documents/:docId/cancel', { schema: { ...V.docCancel, ...routeDocs(D.docCancel) }, preHandler: T }, async (req) =>
      ok(await docs(req).cancel(callerOf(req), id(req), docId(req), b<{ reason: string }>(req).reason)),
    );
    app.post('/stock/transfers/:id/documents/:docId/eway', { schema: { ...V.docEway, ...routeDocs(D.docEway) }, preHandler: T }, async (req) =>
      ok(await docs(req).setEway(callerOf(req), id(req), docId(req), b<{ ewayNo: string }>(req).ewayNo)),
    );

    // ── claims ──
    app.get('/stock/transfer-claims', { schema: { ...V.claimsQuery, ...routeDocs(D.claims) }, preHandler: R }, async (req) =>
      pageBody(await claims(req).list(callerOf(req), { ...str(q(req), 'status'), ...str(q(req), 'transferId'), ...str(q(req), 'warehouseId') }, paging(q(req)))),
    );
    app.get('/stock/transfer-claims/:id', { schema: { ...V.idParam, ...routeDocs(D.claim) }, preHandler: R }, async (req) =>
      ok(await claims(req).get(callerOf(req), id(req))),
    );
    app.post('/stock/transfer-claims', { schema: { ...V.claimCreate, ...routeDocs(D.claimCreate) }, preHandler: RC }, async (req, reply) =>
      reply.code(201).send(
        ok(
          await claims(req).create(
            callerOf(req),
            b<{ transferId: string; lines: ClaimLineInput[]; liableParty: 'CARRIER' | 'SOURCE' | 'DESTINATION'; reason: string; evidenceKeys?: string[] }>(req),
          ),
        ),
      ),
    );
    app.post('/stock/transfer-claims/:id/submit', { schema: { ...V.claimVersion, ...routeDocs(D.claimSubmit) }, preHandler: RC }, async (req) =>
      ok(await claims(req).submit(callerOf(req), id(req), b(req))),
    );
    app.post('/stock/transfer-claims/:id/cancel', { schema: { ...V.claimReason, ...routeDocs(D.claimCancel) }, preHandler: RC }, async (req) =>
      ok(await claims(req).cancel(callerOf(req), id(req), b(req))),
    );
    if (aud === 'admin') {
      const A = audWrite(aud, 'inventory.restock_approve');
      app.post('/stock/transfer-claims/:id/approve', { schema: { ...V.claimApprove, ...routeDocs(D.claimApprove) }, preHandler: A }, async (req) =>
        ok(await claims(req).approve(callerOf(req), id(req), b(req))),
      );
      app.post('/stock/transfer-claims/:id/reject', { schema: { ...V.claimReason, ...routeDocs(D.claimReject) }, preHandler: A }, async (req) =>
        ok(await claims(req).reject(callerOf(req), id(req), b(req))),
      );
    }

    // ── lanes (W12.09) ──
    app.get('/stock/transfer-lanes', { schema: { ...V.lanesQuery, ...routeDocs(D.lanes) }, preHandler: R }, async (req) => {
      const x = q(req);
      return pageBody(
        await engine(req).lanes(
          callerOf(req),
          {
            ...str(x, 'sourceWarehouseId'),
            ...str(x, 'destWarehouseId'),
            ...str(x, 'variantId'),
            ...(x.active === undefined ? {} : { active: x.active === true || x.active === 'true' }),
          },
          paging(x),
        ),
      );
    });
    app.post('/stock/transfer-lanes', { schema: { ...V.laneCreate, ...routeDocs(D.laneCreate) }, preHandler: CFG }, async (req, reply) =>
      reply.code(201).send(ok(await engine(req).createLane(callerOf(req), b<LaneInput>(req)))),
    );
    app.patch('/stock/transfer-lanes/:id', { schema: { ...V.laneUpdate, ...routeDocs(D.laneUpdate) }, preHandler: CFG }, async (req) =>
      ok(await engine(req).updateLane(callerOf(req), id(req), b(req))),
    );
    app.delete('/stock/transfer-lanes/:id', { schema: { ...V.laneDelete, ...routeDocs(D.laneDelete) }, preHandler: CFG }, async (req, reply) => {
      await engine(req).deleteLane(callerOf(req), id(req), Number(q(req).expectedVersion));
      return reply.code(204).send();
    });

    // ── engine (W21.08) ──
    app.get('/stock/replenishment/suggestions', { schema: { ...V.suggestionsQuery, ...routeDocs(D.suggestions) }, preHandler: R }, async (req) =>
      pageBody(
        await engine(req).suggestions(
          callerOf(req),
          { ...str(q(req), 'status'), ...str(q(req), 'warehouseId'), ...str(q(req), 'runDate') },
          paging(q(req)),
        ),
      ),
    );
    app.post('/stock/replenishment/run', { schema: { ...V.runSchema, ...routeDocs(D.run) }, preHandler: CFG }, async (req) =>
      ok(await engine(req).runNow(callerOf(req))),
    );
    app.post(
      '/stock/replenishment/suggestions/:id/approve',
      { schema: { ...V.suggestionApprove, ...routeDocs(D.suggestionApprove) }, preHandler: RQ },
      async (req) => ok(await engine(req).approve(callerOf(req), id(req), b(req))),
    );
    app.post('/stock/replenishment/suggestions/:id/flag', { schema: { ...V.suggestionFlag, ...routeDocs(D.suggestionFlag) }, preHandler: RQ }, async (req) =>
      ok(await engine(req).flag(callerOf(req), id(req), b<{ reason: string }>(req).reason)),
    );
    app.post(
      '/stock/replenishment/suggestions/:id/dismiss',
      { schema: { ...V.suggestionDismiss, ...routeDocs(D.suggestionDismiss) }, preHandler: RQ },
      async (req) => ok(await engine(req).dismiss(callerOf(req), id(req), b<{ reason?: string | null }>(req).reason ?? null)),
    );
  };
