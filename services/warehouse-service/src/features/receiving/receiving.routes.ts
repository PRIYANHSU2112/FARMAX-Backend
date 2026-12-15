import { AUTH_ADMIN } from '../../docs/shared.js';
import { approvalSlaDocs } from '@farmx/common/metrics';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf, rateLimit } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { pageBody } from '../../middleware/paging.js';
import type { DecideLine, LineInput } from './receiving.service.js';
import type { DnInput, DnLineInput } from './receiving.claims.js';
import { receivingDocs } from './receiving.docs.js';
import type { GrnStatus, Resolution, Stage } from './receiving.rules.js';
import * as V from './receiving.validation.js';
import { IDEMPOTENCY } from './receiving.validation.js';

type Q = Record<string, string | number | undefined>;
const svc = (req: FastifyRequest) => req.diScope.resolve('receivingService');
const claims = (req: FastifyRequest) => req.diScope.resolve('receivingClaims');
const reports = (req: FastifyRequest) => req.diScope.resolve('receivingReports');
const id = (req: FastifyRequest) => (req.params as { id: string }).id;
const idem = (req: FastifyRequest) => String(req.headers['idempotency-key']);
const q = (req: FastifyRequest) => req.query as Q;
const opt = (v: string | number | undefined) => (v === undefined ? undefined : String(v));
const strip = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
const pdf = (reply: FastifyReply, file: Buffer, name: string) =>
  reply
    .header('content-type', 'application/pdf')
    .header('content-disposition', `inline; filename="${name}.pdf"`)
    .header('cache-control', 'private, max-age=60')
    .send(file);

/**
 * D-74 W6 receiving, inspection, GRN, variances, debit notes, disposals. Panel `/wms/receiving*`
 * and admin `/admin/wms/receiving*` share handlers; approve / reject (matrix tiers, GLOBAL
 * permissions) exist on the admin audience only.
 */
export const receivingRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = receivingDocs(aud);
    const r = (key: string) => audRead(aud, key);
    const w = (key: string) => audWrite(aud, key);
    const scan =
      aud === 'admin'
        ? w('inventory.receive')
        : [...w('inventory.receive'), rateLimit('scan', 10, 1)];

    // ── lists / reports ──
    app.get(
      '/receiving',
      { schema: { ...V.listQuery, ...routeDocs(D.list) }, preHandler: r('inventory.view') },
      async (req) => {
        const x = q(req);
        return pageBody(
          await svc(req).list(callerOf(req), {
            tab: (x.tab ?? 'pending') as 'pending',
            limit: Number(x.limit),
            ...strip({
              warehouseId: opt(x.warehouseId),
              q: opt(x.q),
              vendorId: opt(x.vendorId),
              from: opt(x.from),
              to: opt(x.to),
              cursor: opt(x.cursor),
              stage: opt(x.stage) as Stage | undefined,
              grnStatus: opt(x.grnStatus) as GrnStatus | undefined,
              scheduledDate: opt(x.scheduledDate),
              categoryId: opt(x.categoryId),
              page: x.page === undefined ? undefined : Number(x.page),
            }),
          }),
        );
      },
    );
    app.get(
      '/receiving/counts',
      { schema: { ...V.countsQuery, ...routeDocs(D.counts) }, preHandler: r('inventory.view') },
      async (req) => ok(await svc(req).counts(callerOf(req), opt(q(req).warehouseId))),
    );
    app.get(
      '/receiving/export.csv',
      { schema: { ...V.exportQuery, ...routeDocs(D.export) }, preHandler: r('inventory.view') },
      async (req, reply) => {
        const x = q(req);
        const csv = await svc(req).exportCsv(callerOf(req), {
          tab: (x.tab ?? 'received') as 'received',
          from: String(x.from),
          to: String(x.to),
          ...strip({ warehouseId: opt(x.warehouseId) }),
        });
        return reply
          .header('content-type', 'text/csv; charset=utf-8')
          .header('content-disposition', 'attachment; filename="receivings.csv"')
          .send(csv);
      },
    );
    app.get(
      '/receiving/overview',
      { schema: { ...V.overviewQuery, ...routeDocs(D.overview) }, preHandler: r('inventory.view') },
      async (req, reply) => {
        const h: unknown = req.headers['if-none-match'];
        const res = await reports(req).overview(
          callerOf(req),
          String(q(req).warehouseId),
          typeof h === 'string' ? h : undefined,
          strip({ from: opt(q(req).from), to: opt(q(req).to) }),
        );
        if (res.etag !== null)
          void reply.header('etag', res.etag).header('cache-control', 'private, no-cache');
        if (res.notModified) return reply.code(304).send();
        return reply.send(ok(res.body));
      },
    );
    app.get(
      '/receiving/top-vendors',
      {
        schema: { ...V.topVendorsQuery, ...routeDocs(D.topVendors) },
        preHandler: r('inventory.view'),
      },
      async (req) => {
        const x = q(req);
        return ok(
          await reports(req).topVendors(callerOf(req), {
            from: String(x.from),
            to: String(x.to),
            limit: Number(x.limit),
            ...strip({ warehouseId: opt(x.warehouseId) }),
          }),
        );
      },
    );
    app.get(
      '/receiving/vendor-scorecards',
      {
        schema: { ...V.scorecardsQuery, ...routeDocs(D.scorecards) },
        preHandler: r('inventory.view'),
      },
      async (req) => {
        const x = q(req);
        return pageBody(
          await reports(req).scorecards(callerOf(req), {
            from: String(x.from),
            to: String(x.to),
            page: Number(x.page),
            limit: Number(x.limit),
            ...strip({ warehouseId: opt(x.warehouseId) }),
          }),
        );
      },
    );
    app.get(
      '/receiving/vendor-scorecard',
      {
        schema: { ...V.scorecardQuery, ...routeDocs(D.scorecard) },
        preHandler: r('inventory.view'),
      },
      async (req) => {
        const x = q(req);
        return ok(
          await reports(req).scorecard(callerOf(req), {
            from: String(x.from),
            to: String(x.to),
            ...strip({ vendorId: opt(x.vendorId), warehouseId: opt(x.warehouseId) }),
          }),
        );
      },
    );
    app.get(
      '/receiving/vendor-scorecard/shipments',
      {
        schema: { ...V.scorecardShipmentsQuery, ...routeDocs(D.scorecardShipments) },
        preHandler: r('inventory.view'),
      },
      async (req) => {
        const x = q(req);
        return pageBody(
          await reports(req).scorecardShipments(callerOf(req), {
            vendorId: String(x.vendorId),
            from: String(x.from),
            to: String(x.to),
            limit: Number(x.limit),
            ...strip({ cursor: opt(x.cursor) }),
          }),
        );
      },
    );

    // ── variances ──
    if (aud === 'admin')
      app.get<{ Querystring: StatsRange }>(
        '/receiving/variances/sla',
        {
          schema: {
            querystring: statsQuery(),
            ...routeDocs(
              approvalSlaDocs({
                tag: D.variances.tag,
                queue: 'receiving variances',
                permission: 'inventory.view',
                auth: AUTH_ADMIN,
                rule: 'Entry = a variance is submitted for approval; decision = approved, resolved or sent back. SLA one working day.',
              }),
            ),
          },
          preHandler: r('inventory.view'),
        },
        async (req) =>
          ok(
            await claims(req).varianceSla(
              callerOf(req),
              req.query,
              req.diScope.resolve('config').SLA_HOLIDAYS,
            ),
          ),
      );
    app.get(
      '/receiving/variances',
      {
        schema: { ...V.variancesQuery, ...routeDocs(D.variances) },
        preHandler: r('inventory.view'),
      },
      async (req) => {
        const x = q(req);
        return pageBody(
          await claims(req).variances(callerOf(req), {
            limit: Number(x.limit),
            ...strip({
              warehouseId: opt(x.warehouseId),
              status: opt(x.status),
              type: opt(x.type),
              vendorId: opt(x.vendorId),
              from: opt(x.from),
              to: opt(x.to),
              cursor: opt(x.cursor),
            }),
          }),
        );
      },
    );
    app.get(
      '/receiving/variances/:id',
      { schema: { ...V.detailSchema, ...routeDocs(D.variance) }, preHandler: r('inventory.view') },
      async (req) => ok(await claims(req).variance(callerOf(req), id(req))),
    );
    app.patch<{
      Body: {
        expectedVersion: number;
        reasonCode?: string | null;
        note?: string | null;
        mediaIds?: string[];
      };
    }>(
      '/receiving/variances/:id',
      {
        schema: { ...V.variancePatch, ...routeDocs(D.patchVariance) },
        preHandler: w('inventory.receive'),
      },
      async (req) => ok(await claims(req).patchVariance(callerOf(req), id(req), req.body)),
    );
    app.post(
      '/receiving/variances/:id/submit',
      {
        schema: { ...V.detailSchema, ...routeDocs(D.submitVariance) },
        preHandler: w('inventory.receive'),
      },
      async (req) => ok(await claims(req).submitVariance(callerOf(req), id(req))),
    );
    app.post<{ Body: { response: string } }>(
      '/receiving/variances/:id/vendor-response',
      {
        schema: { ...V.vendorResponseSchema, ...routeDocs(D.vendorResponse) },
        preHandler: w('inventory.receive'),
      },
      async (req) =>
        ok(await claims(req).vendorResponse(callerOf(req), id(req), req.body.response)),
    );
    app.post<{ Body: { resolution: Resolution; note?: string | null } }>(
      '/receiving/variances/:id/resolve',
      {
        schema: { ...V.resolveSchema, ...routeDocs(D.resolveVariance) },
        preHandler: w('inventory.receive'),
      },
      async (req) =>
        ok(
          await claims(req).resolveVariance(
            callerOf(req),
            id(req),
            req.body.resolution,
            req.body.note ?? null,
          ),
        ),
    );

    // ── debit notes ──
    app.post<{ Body: DnInput }>(
      '/receiving/debit-notes',
      {
        schema: { ...V.dnCreate, ...routeDocs(D.createDn) },
        preHandler: w('receiving.debit_note_manage'),
      },
      async (req, reply) =>
        reply.code(201).send(ok(await claims(req).createDebitNote(callerOf(req), req.body))),
    );
    if (aud === 'admin')
      app.get<{ Querystring: StatsRange }>(
        '/receiving/debit-notes/sla',
        {
          schema: {
            querystring: statsQuery(),
            ...routeDocs(
              approvalSlaDocs({
                tag: D.dns.tag,
                queue: 'debit notes',
                permission: 'inventory.view',
                auth: AUTH_ADMIN,
                rule: 'Entry = a debit note is submitted for approval; decision = approved, cancelled or sent back. SLA one working day.',
              }),
            ),
          },
          preHandler: r('inventory.view'),
        },
        async (req) =>
          ok(
            await claims(req).debitNoteSla(
              callerOf(req),
              req.query,
              req.diScope.resolve('config').SLA_HOLIDAYS,
            ),
          ),
      );
    app.get(
      '/receiving/debit-notes',
      { schema: { ...V.dnQuery, ...routeDocs(D.dns) }, preHandler: r('inventory.view') },
      async (req) => {
        const x = q(req);
        return pageBody(
          await claims(req).debitNotes(callerOf(req), {
            limit: Number(x.limit),
            ...strip({
              warehouseId: opt(x.warehouseId),
              status: opt(x.status),
              vendorId: opt(x.vendorId),
              receivingId: opt(x.receivingId),
              from: opt(x.from),
              to: opt(x.to),
              cursor: opt(x.cursor),
            }),
          }),
        );
      },
    );
    app.get(
      '/receiving/debit-notes/:id',
      { schema: { ...V.detailSchema, ...routeDocs(D.dn) }, preHandler: r('inventory.view') },
      async (req) => ok(await claims(req).debitNote(callerOf(req), id(req))),
    );
    app.patch<{ Body: { expectedVersion: number; reason?: string | null; lines?: DnLineInput[] } }>(
      '/receiving/debit-notes/:id',
      {
        schema: { ...V.dnPatch, ...routeDocs(D.patchDn) },
        preHandler: w('receiving.debit_note_manage'),
      },
      async (req) => ok(await claims(req).patchDebitNote(callerOf(req), id(req), req.body)),
    );
    app.post(
      '/receiving/debit-notes/:id/submit',
      {
        schema: { ...V.detailSchema, ...routeDocs(D.submitDn) },
        preHandler: w('receiving.debit_note_manage'),
      },
      async (req) => ok(await claims(req).submitDebitNote(callerOf(req), id(req))),
    );
    app.post<{ Body: { note: string } }>(
      '/receiving/debit-notes/:id/cancel',
      {
        schema: { ...V.dnCancel, ...routeDocs(D.cancelDn) },
        preHandler: w('receiving.debit_note_manage'),
      },
      async (req) => ok(await claims(req).cancelDebitNote(callerOf(req), id(req), req.body.note)),
    );
    app.get(
      '/receiving/debit-notes/:id/pdf',
      { schema: { ...V.detailSchema, ...routeDocs(D.dnPdf) }, preHandler: r('inventory.view') },
      async (req, reply) => {
        const p = await claims(req).debitNotePdf(callerOf(req), id(req));
        return pdf(reply, p.file, p.name);
      },
    );

    // ── disposals ──
    if (aud === 'admin')
      app.get<{ Querystring: StatsRange }>(
        '/receiving/disposals/sla',
        {
          schema: {
            querystring: statsQuery(),
            ...routeDocs(
              approvalSlaDocs({
                tag: D.disposals.tag,
                queue: 'rejected stock to write off',
                permission: 'inventory.view',
                auth: AUTH_ADMIN,
                rule: 'Entry = a write-off of rejected stock is raised; decision = approved or rejected. SLA one working day.',
              }),
            ),
          },
          preHandler: r('inventory.view'),
        },
        async (req) =>
          ok(
            await claims(req).disposalSla(
              callerOf(req),
              req.query,
              req.diScope.resolve('config').SLA_HOLIDAYS,
            ),
          ),
      );
    app.get(
      '/receiving/disposals',
      {
        schema: { ...V.disposalsQuery, ...routeDocs(D.disposals) },
        preHandler: r('inventory.view'),
      },
      async (req) => {
        const x = q(req);
        return pageBody(
          await claims(req).disposals(callerOf(req), {
            limit: Number(x.limit),
            ...strip({
              warehouseId: opt(x.warehouseId),
              status: opt(x.status),
              receivingId: opt(x.receivingId),
              from: opt(x.from),
              to: opt(x.to),
              cursor: opt(x.cursor),
            }),
          }),
        );
      },
    );

    // ── admin approvals (matrix tiers; GLOBAL) ──
    if (aud === 'admin') {
      const decide = (
        path: string,
        doc: (typeof D)['approveVariance'],
        key: string,
        fn: (req: FastifyRequest, note: string | null) => Promise<unknown>,
      ) =>
        app.post<{ Body: { note?: string | null } }>(
          path,
          { schema: { ...V.decisionSchema, ...routeDocs(doc) }, preHandler: w(key) },
          async (req) => ok(await fn(req, req.body.note ?? null)),
        );
      decide(
        '/receiving/variances/:id/approve',
        D.approveVariance,
        'receiving.variance_approve',
        (req, n) => claims(req).decideVariance(callerOf(req), id(req), true, n),
      );
      decide(
        '/receiving/variances/:id/reject',
        D.rejectVariance,
        'receiving.variance_approve',
        (req, n) => claims(req).decideVariance(callerOf(req), id(req), false, n),
      );
      decide(
        '/receiving/debit-notes/:id/approve',
        D.approveDn,
        'receiving.debit_note_approve',
        (req, n) => claims(req).decideDebitNote(callerOf(req), id(req), true, n),
      );
      decide(
        '/receiving/debit-notes/:id/reject',
        D.rejectDn,
        'receiving.debit_note_approve',
        (req, n) => claims(req).decideDebitNote(callerOf(req), id(req), false, n),
      );
      decide(
        '/receiving/disposals/:id/approve',
        D.approveDisposal,
        'inventory.write_off',
        (req, n) => claims(req).decideDisposal(callerOf(req), id(req), true, n),
      );
      decide('/receiving/disposals/:id/reject', D.rejectDisposal, 'inventory.write_off', (req, n) =>
        claims(req).decideDisposal(callerOf(req), id(req), false, n),
      );
      // D-78 GRN approval (approve = generate the GRN)
      app.post<{ Body: { note?: string | null } }>(
        '/receiving/:id/grn/approve',
        {
          schema: { ...V.decisionSchema, headers: IDEMPOTENCY, ...routeDocs(D.grnApprove) },
          preHandler: w('receiving.grn_approve'),
        },
        async (req) =>
          ok(await svc(req).grnApprove(callerOf(req), id(req), idem(req), req.body.note ?? null)),
      );
      app.post<{ Body: { note: string } }>(
        '/receiving/:id/grn/reject',
        {
          schema: { ...V.grnRejectSchema, ...routeDocs(D.grnReject) },
          preHandler: w('receiving.grn_approve'),
        },
        async (req) => ok(await svc(req).grnReject(callerOf(req), id(req), req.body.note)),
      );
    }

    // ── one receiving ──
    app.post<{
      Body: {
        warehouseId: string;
        restockRequestId?: string | null;
        vendorId?: string | null;
        mode?: 'STANDARD' | 'BLIND';
      };
    }>(
      '/receiving',
      { schema: { ...V.startSchema, ...routeDocs(D.start) }, preHandler: w('inventory.receive') },
      async (req, reply) => reply.code(201).send(ok(await svc(req).start(callerOf(req), req.body))),
    );
    app.post<{ Body: Parameters<ReturnType<typeof svc>['quickCreate']>[1] }>(
      '/receiving/quick',
      { schema: { ...V.quickSchema, ...routeDocs(D.quick) }, preHandler: w('inventory.receive') },
      async (req, reply) =>
        sendIdempotent(req, reply, 'receiving.quick', 201, () =>
          svc(req).quickCreate(callerOf(req), req.body),
        ),
    );
    app.get(
      '/receiving/:id',
      { schema: { ...V.detailSchema, ...routeDocs(D.detail) }, preHandler: r('inventory.view') },
      async (req) => ok(await svc(req).detail(callerOf(req), id(req))),
    );
    app.put<{ Body: { challanNo: string; challanDate: string; mediaId?: string | null } }>(
      '/receiving/:id/challan',
      {
        schema: { ...V.challanSchema, ...routeDocs(D.challan) },
        preHandler: w('inventory.receive'),
      },
      async (req) => ok(await svc(req).challan(callerOf(req), id(req), req.body)),
    );
    app.put<{ Body: { dockCode?: string | null; stagingAreaId?: string | null } }>(
      '/receiving/:id/staging',
      {
        schema: { ...V.stagingSchema, ...routeDocs(D.staging) },
        preHandler: w('inventory.receive'),
      },
      async (req) => ok(await svc(req).staging(callerOf(req), id(req), req.body)),
    );
    app.put<{ Body: { expectedVersion: number; lines: LineInput[] } }>(
      '/receiving/:id/lines',
      { schema: { ...V.linesSchema, ...routeDocs(D.lines) }, preHandler: w('inventory.receive') },
      async (req) => ok(await svc(req).putLines(callerOf(req), id(req), req.body)),
    );
    app.get(
      '/receiving/:id/blind',
      { schema: { ...V.detailSchema, ...routeDocs(D.blind) }, preHandler: r('inventory.view') },
      async (req) => ok(await svc(req).blind(callerOf(req), id(req))),
    );
    app.post<{ Body: { scanId: string; code: string; qty: number; stagingCode?: string | null } }>(
      '/receiving/:id/blind/scans',
      { schema: { ...V.scanSchema, ...routeDocs(D.blindScan) }, preHandler: scan },
      async (req) => ok(await svc(req).blindScan(callerOf(req), id(req), req.body)),
    );
    app.post(
      '/receiving/:id/blind/scans/:scanId/void',
      {
        schema: { ...V.voidScanSchema, ...routeDocs(D.voidScan) },
        preHandler: w('inventory.receive'),
      },
      async (req) =>
        ok(
          await svc(req).voidScan(
            callerOf(req),
            id(req),
            (req.params as { scanId: string }).scanId,
          ),
        ),
    );
    app.post(
      '/receiving/:id/blind/submit',
      {
        schema: { ...V.detailSchema, ...routeDocs(D.blindSubmit) },
        preHandler: w('inventory.receive'),
      },
      async (req) => ok(await svc(req).blindSubmit(callerOf(req), id(req))),
    );
    app.get(
      '/receiving/:id/three-way-match',
      { schema: { ...V.detailSchema, ...routeDocs(D.threeWayMatch) }, preHandler: r('inventory.view') },
      async (req) => ok(await svc(req).threeWayMatch(callerOf(req), id(req))),
    );
    app.get(
      '/receiving/:id/summary',
      { schema: { ...V.detailSchema, ...routeDocs(D.summary) }, preHandler: r('inventory.view') },
      async (req) => ok(await svc(req).summary(callerOf(req), id(req))),
    );
    app.post(
      '/receiving/:id/confirm',
      {
        schema: { ...V.detailSchema, headers: IDEMPOTENCY, ...routeDocs(D.confirm) },
        preHandler: w('inventory.receive'),
      },
      async (req) => ok(await svc(req).confirm(callerOf(req), id(req), idem(req))),
    );
    app.post<{ Body: { reason: string } }>(
      '/receiving/:id/void',
      { schema: { ...V.voidSchema, ...routeDocs(D.void) }, preHandler: w('inventory.receive') },
      async (req) => ok(await svc(req).void(callerOf(req), id(req), req.body.reason)),
    );
    app.get(
      '/receiving/:id/inspection',
      {
        schema: { ...V.detailSchema, ...routeDocs(D.inspection) },
        preHandler: r('inventory.view'),
      },
      async (req) => ok(await svc(req).inspection(callerOf(req), id(req))),
    );
    app.put<{
      Body: {
        checks: { code: string; passed: boolean; note?: string | null }[];
        remarks?: string | null;
        mediaIds?: string[];
      };
    }>(
      '/receiving/:id/inspection',
      {
        schema: { ...V.checksSchema, ...routeDocs(D.saveChecks) },
        preHandler: w('receiving.inspect'),
      },
      async (req) => ok(await svc(req).saveChecks(callerOf(req), id(req), req.body)),
    );
    app.post<{ Body: { lines: DecideLine[]; remarks?: string | null; recordVariance?: boolean } }>(
      '/receiving/:id/inspection/decide',
      { schema: { ...V.decideSchema, ...routeDocs(D.decide) }, preHandler: w('receiving.inspect') },
      async (req) => ok(await svc(req).decide(callerOf(req), id(req), req.body)),
    );
    app.get(
      '/receiving/:id/verification',
      {
        schema: { ...V.detailSchema, ...routeDocs(D.verification) },
        preHandler: r('inventory.view'),
      },
      async (req) => ok(await svc(req).verification(callerOf(req), id(req))),
    );
    app.post(
      '/receiving/:id/grn',
      {
        schema: { ...V.detailSchema, headers: IDEMPOTENCY, ...routeDocs(D.grn) },
        preHandler: w('receiving.grn'),
      },
      async (req) => ok(await svc(req).grn(callerOf(req), id(req), idem(req))),
    );
    app.post<{ Body: { note?: string | null } }>(
      '/receiving/:id/grn/submit',
      {
        schema: { ...V.grnSubmitSchema, ...routeDocs(D.grnSubmit) },
        preHandler: w('receiving.grn'),
      },
      async (req) => ok(await svc(req).grnSubmit(callerOf(req), id(req), req.body.note ?? null)),
    );
    app.get(
      '/receiving/:id/comments',
      { schema: { ...V.detailSchema, ...routeDocs(D.comments) }, preHandler: r('inventory.view') },
      async (req) => ok(await svc(req).comments(callerOf(req), id(req))),
    );
    app.post<{ Body: { body: string } }>(
      '/receiving/:id/comments',
      {
        schema: { ...V.commentSchema, ...routeDocs(D.addComment) },
        preHandler: w('inventory.view'),
      },
      async (req, reply) =>
        reply
          .code(201)
          .send(ok(await svc(req).addComment(callerOf(req), id(req), req.body.body))),
    );
    app.get(
      '/receiving/:id/timeline',
      { schema: { ...V.detailSchema, ...routeDocs(D.timeline) }, preHandler: r('inventory.view') },
      async (req) => ok(await svc(req).timeline(callerOf(req), id(req))),
    );
    app.get(
      '/receiving/:id/grn.pdf',
      { schema: { ...V.detailSchema, ...routeDocs(D.grnPdf) }, preHandler: r('inventory.view') },
      async (req, reply) => {
        const p = await svc(req).grnPdf(callerOf(req), id(req));
        return pdf(reply, p.file, p.name);
      },
    );
    app.post<{
      Body: {
        lines: { receiptId: string; lineNo: number; qty: number }[];
        reasonCode: string;
        note?: string | null;
        mediaIds?: string[];
      };
    }>(
      '/receiving/:id/rejected/dispose',
      {
        schema: { ...V.disposeSchema, ...routeDocs(D.dispose) },
        preHandler: w('inventory.receive'),
      },
      async (req, reply) =>
        reply.code(201).send(ok(await claims(req).raiseDisposal(callerOf(req), id(req), req.body))),
    );
  };
