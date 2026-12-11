import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, audWriteAny, callerOf } from '../../middleware/guards.js';
import { type Paging, pageBody } from '../../middleware/paging.js';
import { APPROVER_PERMISSIONS } from '../approvals/index.js';
import { quarantineDocs } from './quarantine.docs.js';
import type { ExpiryBucket } from './quarantine.rules.js';
import * as V from './quarantine.validation.js';

type Q = Record<string, string | number | undefined>;
const q = (req: FastifyRequest) => req.query as Q;
const id = (req: FastifyRequest) => (req.params as { id: string }).id;
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed view of the validated body
const b = <T>(req: FastifyRequest) => req.body as T;
const paging = (x: Q): Paging => ({
  limit: Number(x.limit ?? 20),
  ...(x.cursor === undefined ? {} : { cursor: String(x.cursor) }),
});
const pick = (x: Q, ...keys: string[]) =>
  Object.fromEntries(keys.flatMap((k) => (x[k] === undefined ? [] : [[k, String(x[k])]]))) as Record<string, string>;
const svc = (req: FastifyRequest) => req.diScope.resolve('quarantineService');
const wo = (req: FastifyRequest) => req.diScope.resolve('quarantineWriteOffs');
const rtv = (req: FastifyRequest) => req.diScope.resolve('vendorReturns');

/**
 * D-77 W14 on both audiences (`/wms/quarantine/*`, admin = GLOBAL). Approvals check their exact
 * GLOBAL key and maker ≠ checker in the service.
 */
export const quarantineRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = quarantineDocs(aud);
    const R = audRead(aud, 'quality.view');
    const H = audWrite(aud, 'quality.hold_create');
    const QA = audWrite(aud, 'quality.deviation_close');
    const REL = audWrite(aud, 'inventory.quarantine_release');
    const DISP = audWriteAny(aud, ['quality.hold_create', 'inventory.quarantine_release', 'receiving.debit_note_manage']);
    // Finance step needs the write-off's matrix tier key (any approver key); QA step deviation_close.
    const WOA = audWriteAny(aud, ['quality.deviation_close', ...APPROVER_PERMISSIONS]);
    const DN = audWrite(aud, 'receiving.debit_note_manage');

    app.get('/quarantine/kpis', { schema: { ...V.kpisQuery, ...routeDocs(D.kpis) }, preHandler: R }, async (req) =>
      ok(await svc(req).kpis(callerOf(req), pick(q(req), 'warehouseId').warehouseId)),
    );

    // ── holds ──
    app.get('/quarantine/holds', { schema: { ...V.holdsQuery, ...routeDocs(D.holds) }, preHandler: R }, async (req) =>
      pageBody(await svc(req).holds(callerOf(req), pick(q(req), 'warehouseId', 'status', 'reasonCode', 'batchId', 'q'), paging(q(req)))),
    );
    app.get('/quarantine/holds/:id', { schema: { ...V.idParam, ...routeDocs(D.hold) }, preHandler: R }, async (req) =>
      ok(await svc(req).getHold(callerOf(req), id(req))),
    );
    app.post('/quarantine/holds', { schema: { ...V.holdCreate, ...routeDocs(D.holdCreate) }, preHandler: H }, async (req, reply) =>
      reply.code(201).send(ok(await svc(req).createHold(callerOf(req), b(req)))),
    );
    app.post('/quarantine/holds/:id/escalate', { schema: { ...V.holdEscalate, ...routeDocs(D.holdEscalate) }, preHandler: H }, async (req) =>
      ok(await svc(req).escalate(callerOf(req), id(req), b(req))),
    );
    app.post('/quarantine/holds/:id/investigation', { schema: { ...V.idParam, ...routeDocs(D.holdInvestigation) }, preHandler: H }, async (req, reply) =>
      reply.code(201).send(ok(await svc(req).openForHold(callerOf(req), id(req)))),
    );
    app.post('/quarantine/holds/:id/cancel', { schema: { ...V.holdCancel, ...routeDocs(D.holdCancel) }, preHandler: REL }, async (req) =>
      ok(await svc(req).cancelHold(callerOf(req), id(req), b(req))),
    );
    app.post('/quarantine/holds/:id/disposition', { schema: { ...V.holdDisposition, ...routeDocs(D.holdDisposition) }, preHandler: DISP }, async (req) =>
      ok(await svc(req).disposition(callerOf(req), id(req), b(req))),
    );

    // ── investigations (W14.07 = W10.07) ──
    app.get('/quarantine/investigations', { schema: { ...V.investigationsQuery, ...routeDocs(D.investigations) }, preHandler: R }, async (req) =>
      pageBody(await svc(req).investigations(callerOf(req), pick(q(req), 'warehouseId', 'status', 'source'), paging(q(req)))),
    );
    app.get('/quarantine/investigations/:id', { schema: { ...V.idParam, ...routeDocs(D.investigation) }, preHandler: R }, async (req) =>
      ok(await svc(req).investigation(callerOf(req), id(req))),
    );
    app.patch('/quarantine/investigations/:id', { schema: { ...V.investigationPatch, ...routeDocs(D.investigationPatch) }, preHandler: H }, async (req) =>
      ok(await svc(req).patchInvestigation(callerOf(req), id(req), b(req))),
    );
    app.post('/quarantine/investigations/:id/submit', { schema: { ...V.investigationSubmit, ...routeDocs(D.investigationSubmit) }, preHandler: H }, async (req) =>
      ok(await svc(req).submitInvestigation(callerOf(req), id(req), b(req))),
    );
    app.post('/quarantine/investigations/:id/decide', { schema: { ...V.investigationDecide, ...routeDocs(D.investigationDecide) }, preHandler: QA }, async (req) =>
      ok(await svc(req).decideInvestigation(callerOf(req), id(req), b(req))),
    );
    app.post('/quarantine/investigations/:id/cancel', { schema: { ...V.investigationCancel, ...routeDocs(D.investigationCancel) }, preHandler: H }, async (req) =>
      ok(await svc(req).cancelInvestigation(callerOf(req), id(req), b(req))),
    );

    // ── expiry + stock dispositions (W14.04 / W14.05) ──
    app.get('/quarantine/expiry', { schema: { ...V.expiryQuery, ...routeDocs(D.expiry) }, preHandler: R }, async (req) => {
      const x = q(req);
      return pageBody(
        await svc(req).expiry(
          callerOf(req),
          { ...pick(x, 'warehouseId', 'ownerType', 'q'), bucket: String(x.bucket) as ExpiryBucket },
          paging(x),
        ),
      );
    });
    app.post('/quarantine/dispositions', { schema: { ...V.dispositionCreate, ...routeDocs(D.dispositionCreate) }, preHandler: DISP }, async (req, reply) => {
      const body = b<{ type: 'RTV' | 'DISPOSAL' } & Parameters<ReturnType<typeof wo>['create']>[1] & { vendorId?: string }>(req);
      const { type, ...rest } = body;
      return reply.code(201).send(ok(type === 'RTV' ? await rtv(req).create(callerOf(req), rest) : await wo(req).create(callerOf(req), rest)));
    });

    // ── write-offs (W14.09) ──
    app.get('/quarantine/write-offs', { schema: { ...V.writeOffsQuery, ...routeDocs(D.writeOffs) }, preHandler: R }, async (req) =>
      pageBody(await wo(req).list(callerOf(req), pick(q(req), 'warehouseId', 'status', 'source', 'batchId'), paging(q(req)))),
    );
    app.get('/quarantine/write-offs/:id', { schema: { ...V.idParam, ...routeDocs(D.writeOff) }, preHandler: R }, async (req) =>
      ok(await wo(req).get(callerOf(req), id(req))),
    );
    app.post('/quarantine/write-offs/:id/submit', { schema: { ...V.writeOffSubmit, ...routeDocs(D.writeOffSubmit) }, preHandler: H }, async (req) =>
      ok(await wo(req).submit(callerOf(req), id(req), b(req))),
    );
    app.post('/quarantine/write-offs/:id/cancel', { schema: { ...V.writeOffReason, ...routeDocs(D.writeOffCancel) }, preHandler: H }, async (req) =>
      ok(await wo(req).cancel(callerOf(req), id(req), b(req))),
    );
    app.post('/quarantine/write-offs/:id/certificate', { schema: { ...V.writeOffCertificate, ...routeDocs(D.writeOffCertificate) }, preHandler: H }, async (req) =>
      ok(await wo(req).certificate(callerOf(req), id(req), b(req))),
    );
    if (aud === 'admin') {
      app.post('/quarantine/write-offs/:id/qa-approve', { schema: { ...V.writeOffApprove, ...routeDocs(D.writeOffQa) }, preHandler: QA }, async (req) =>
        ok(await wo(req).qaApprove(callerOf(req), id(req), b(req))),
      );
      app.post('/quarantine/write-offs/:id/finance-approve', { schema: { ...V.writeOffApprove, ...routeDocs(D.writeOffFinance) }, preHandler: WOA }, async (req) =>
        ok(await wo(req).financeApprove(callerOf(req), id(req), b(req))),
      );
      app.post('/quarantine/write-offs/:id/reject', { schema: { ...V.writeOffReason, ...routeDocs(D.writeOffReject) }, preHandler: WOA }, async (req) =>
        ok(await wo(req).reject(callerOf(req), id(req), b(req))),
      );
    }

    // ── returns to vendor (W14.10) ──
    app.get('/quarantine/vendor-returns', { schema: { ...V.vendorReturnsQuery, ...routeDocs(D.vendorReturns) }, preHandler: R }, async (req) =>
      pageBody(await rtv(req).list(callerOf(req), pick(q(req), 'warehouseId', 'status', 'vendorId', 'source'), paging(q(req)))),
    );
    app.get('/quarantine/vendor-returns/:id', { schema: { ...V.idParam, ...routeDocs(D.vendorReturn) }, preHandler: R }, async (req) =>
      ok(await rtv(req).get(callerOf(req), id(req))),
    );
    app.get('/quarantine/vendor-returns/:id/pdf', { schema: { ...V.idParam, ...routeDocs(D.vendorReturnPdf) }, preHandler: R }, async (req, reply) => {
      const pdf = await rtv(req).pdf(callerOf(req), id(req));
      return reply
        .header('content-type', 'application/pdf')
        .header('content-disposition', `inline; filename="${pdf.fileName}"`)
        .header('cache-control', 'private, max-age=60')
        .send(pdf.body);
    });
    app.post('/quarantine/vendor-returns/:id/dispatch', { schema: { ...V.vendorReturnDispatch, ...routeDocs(D.vendorReturnDispatch) }, preHandler: DN }, async (req) =>
      ok(await rtv(req).dispatch(callerOf(req), id(req), b(req))),
    );
    app.post('/quarantine/vendor-returns/:id/close', { schema: { ...V.vendorReturnClose, ...routeDocs(D.vendorReturnClose) }, preHandler: DN }, async (req) =>
      ok(await rtv(req).close(callerOf(req), id(req), b(req))),
    );
    app.post('/quarantine/vendor-returns/:id/cancel', { schema: { ...V.vendorReturnCancel, ...routeDocs(D.vendorReturnCancel) }, preHandler: DN }, async (req) =>
      ok(await rtv(req).cancel(callerOf(req), id(req), b(req))),
    );
    if (aud === 'admin')
      app.post(
        '/quarantine/vendor-returns/:id/approve',
        { schema: { ...V.vendorReturnApprove, ...routeDocs(D.vendorReturnApprove) }, preHandler: audWrite(aud, 'receiving.debit_note_approve') },
        async (req) => ok(await rtv(req).approve(callerOf(req), id(req), b(req))),
      );
  };
