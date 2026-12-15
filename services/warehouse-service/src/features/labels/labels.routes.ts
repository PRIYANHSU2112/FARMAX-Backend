import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf, rateLimit } from '../../middleware/guards.js';
import { pageBody } from '../../middleware/paging.js';
import { labelsDocs } from './labels.docs.js';
import type { PrintInput } from './labels.print.js';
import type { ReprintRequestInput } from './labels.reprints.js';
import type { Level, LevelInput, PrintSettingsInput, RelabelReason } from './labels.rules.js';
import * as V from './labels.validation.js';
import { IDEMPOTENCY } from './labels.validation.js';

type Q = Record<string, string | number | boolean | undefined>;
const svc = (req: FastifyRequest) => req.diScope.resolve('labelsService');
const print = (req: FastifyRequest) => req.diScope.resolve('labelsPrint');
const reprints = (req: FastifyRequest) => req.diScope.resolve('labelsReprints');
const id = (req: FastifyRequest) => (req.params as { id: string }).id;
const code = (req: FastifyRequest) => (req.params as { code: string }).code;
const receiptId = (req: FastifyRequest) => (req.params as { receiptId: string }).receiptId;
const q = (req: FastifyRequest) => req.query as Q;
const opt = (v: string | number | boolean | undefined) => (v === undefined ? undefined : String(v));
const strip = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };

/**
 * D-74 W7 QR labels (02.09–02.12, 02.59–02.67). Panel `/wms/labels*` and admin
 * `/admin/wms/labels*` share handlers.
 */
export const labelsRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = labelsDocs(aud);
    const r = audRead(aud, 'inventory.view');
    const w = audWrite(aud, 'labels.manage');
    const scan = aud === 'admin' ? w : [...w, rateLimit('scan', 10, 1)];
    /** D-78 (D4): on the warehouse panel a reprint is a request for approval; admin reprints directly. */
    const askReprint = async (req: FastifyRequest, input: ReprintRequestInput) => ({
      approvalRequired: true,
      request: await reprints(req).create(callerOf(req), input),
    });

    // ── queue + hierarchy ──
    app.get('/labels/queue', { schema: { ...V.queueQuery, ...routeDocs(D.queue) }, preHandler: r }, async (req) => {
      const x = q(req);
      return pageBody(
        await svc(req).queue(callerOf(req), {
          limit: Number(x.limit),
          ...strip({
            warehouseId: opt(x.warehouseId),
            status: opt(x.status) as 'PENDING' | undefined,
            q: opt(x.q ?? x.cnNo),
            vendorId: opt(x.vendorId),
            variantId: opt(x.variantId),
            from: opt(x.from),
            to: opt(x.to),
            cursor: opt(x.cursor),
            grnNo: opt(x.grnNo),
            level: opt(x.level) as Level | undefined,
          }),
        }),
      );
    });
    app.get('/labels/queue/kpis', { schema: { ...V.kpisQuery, ...routeDocs(D.queueKpis) }, preHandler: r }, async (req) =>
      ok(await svc(req).queueKpis(callerOf(req), opt(q(req).warehouseId))),
    );
    app.get('/labels/consignments/:receiptId', { schema: { ...V.consignment, ...routeDocs(D.consignment) }, preHandler: r }, async (req) =>
      ok(await svc(req).consignment(callerOf(req), receiptId(req))),
    );
    app.put('/labels/consignments/:receiptId/hierarchy', { schema: { ...V.hierarchy, ...routeDocs(D.hierarchy) }, preHandler: w }, async (req) =>
      ok(await svc(req).setHierarchy(callerOf(req), receiptId(req), req.body as { expectedVersion: number; lines: { lineNo: number; levels: LevelInput[] }[] })),
    );
    app.get('/labels/consignments/:receiptId/completion', { schema: { ...V.consignment, ...routeDocs(D.completion) }, preHandler: r }, async (req) =>
      ok(await svc(req).completion(callerOf(req), receiptId(req))),
    );
    app.post('/labels/consignments/:receiptId/complete', { schema: { ...V.consignment, ...routeDocs(D.complete) }, preHandler: w }, async (req) =>
      ok(await svc(req).complete(callerOf(req), receiptId(req))),
    );

    // ── jobs ──
    app.post('/labels/jobs/preview', { schema: { ...V.preview, ...routeDocs(D.preview) }, preHandler: r }, async (req) =>
      ok(await svc(req).preview(callerOf(req), req.body as { receiptId: string; lineNo: number; levels?: LevelInput[] })),
    );
    app.post('/labels/jobs', { schema: { ...V.createJob, headers: IDEMPOTENCY, ...routeDocs(D.createJob) }, preHandler: w }, async (req, reply) => {
      const res = await svc(req).createJob(
        callerOf(req),
        req.body as { receiptId: string; lineNo: number; levels?: LevelInput[] },
        String(req.headers['idempotency-key']),
      );
      return reply.code(res.status).send(ok(res.job));
    });
    app.get('/labels/jobs', { schema: { ...V.jobsQuery, ...routeDocs(D.jobs) }, preHandler: r }, async (req) => {
      const x = q(req);
      return ok(
        await svc(req).jobs(callerOf(req), {
          page: Number(x.page),
          limit: Number(x.limit),
          ...strip({
            warehouseId: opt(x.warehouseId),
            status: opt(x.status),
            variantId: opt(x.variantId),
            from: opt(x.from),
            to: opt(x.to),
            q: opt(x.q),
          }),
        }),
      );
    });
    app.get('/labels/jobs/:id', { schema: { ...V.job, ...routeDocs(D.job) }, preHandler: r }, async (req) => ok(await svc(req).job(callerOf(req), id(req))));
    app.post('/labels/jobs/:id/retry', { schema: { ...V.job, ...routeDocs(D.retryJob) }, preHandler: w }, async (req) =>
      ok(await svc(req).retryJob(callerOf(req), id(req))),
    );
    app.post('/labels/jobs/:id/cancel', { schema: { ...V.cancelJob, ...routeDocs(D.cancelJob) }, preHandler: w }, async (req) =>
      ok(await svc(req).cancelJob(callerOf(req), id(req), (req.body as { reason: string }).reason)),
    );
    app.get('/labels/jobs/:id/manifest.csv', { schema: { ...V.job, ...routeDocs(D.manifest) }, preHandler: r }, async (req, reply) =>
      reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="labels-${id(req)}.csv"`)
        .send(await svc(req).manifestCsv(callerOf(req), id(req))),
    );

    // ── labels ──
    app.get('/labels', { schema: { ...V.listQuery, ...routeDocs(D.list) }, preHandler: r }, async (req) => {
      const x = q(req);
      const page = await svc(req).list(callerOf(req), {
        limit: Number(x.limit),
        facets: x.facets === true || x.facets === 'true',
        ...strip({
          jobId: opt(x.jobId),
          receiptId: opt(x.receiptId),
          cnNo: opt(x.cnNo),
          level: opt(x.level) as Level | undefined,
          printStatus: opt(x.printStatus),
          scanStatus: opt(x.scanStatus),
          q: opt(x.q),
          cursor: opt(x.cursor),
        }),
      });
      const body = pageBody(page);
      return 'facets' in page ? { ...body, meta: { ...body.meta, facets: page.facets } } : body;
    });
    app.post('/labels/scan', { schema: { ...V.scan, ...routeDocs(D.scan) }, preHandler: scan }, async (req) =>
      ok(await svc(req).scan(callerOf(req), req.body as { warehouseId: string; code: string; expectedReceiptId?: string })),
    );
    app.get('/labels/resolve', { schema: { ...V.resolveQuery, ...routeDocs(D.resolve) }, preHandler: r }, async (req) =>
      ok(await svc(req).resolve(callerOf(req), String(q(req).code))),
    );
    app.post('/labels/reprint', { schema: { ...V.reprintMany, ...routeDocs(D.reprintMany) }, preHandler: w }, async (req, reply) => {
      const b = req.body as ReprintRequestInput;
      return reply.code(201).send(ok(aud === 'panel' ? await askReprint(req, b) : await print(req).reprint(callerOf(req), b)));
    });

    // ── D-78 (D4) reprint requests ──
    app.get('/labels/reprint-requests', { schema: { ...V.reprintRequestsQuery, ...routeDocs(D.reprintRequests) }, preHandler: r }, async (req) => {
      const x = q(req);
      return pageBody(
        await reprints(req).list(callerOf(req), {
          page: Number(x.page),
          limit: Number(x.limit),
          ...strip({ warehouseId: opt(x.warehouseId), status: opt(x.status) }),
        }),
      );
    });
    app.post('/labels/reprint-requests', { schema: { ...V.reprintMany, ...routeDocs(D.reprintRequestCreate) }, preHandler: w }, async (req, reply) =>
      reply.code(201).send(ok(await reprints(req).create(callerOf(req), req.body as ReprintRequestInput))),
    );
    app.get('/labels/reprint-requests/:id', { schema: { ...V.reprintRequest, ...routeDocs(D.reprintRequest) }, preHandler: r }, async (req) =>
      ok(await reprints(req).get(callerOf(req), id(req))),
    );
    if (aud === 'admin') {
      const approver = audWrite(aud, 'labels.reprint_approve');
      app.post('/labels/reprint-requests/:id/approve', { schema: { ...V.reprintApprove, ...routeDocs(D.reprintApprove) }, preHandler: approver }, async (req) =>
        ok(await reprints(req).decide(callerOf(req), id(req), true, (req.body as { note?: string | null }).note ?? null)),
      );
      app.post('/labels/reprint-requests/:id/reject', { schema: { ...V.reprintReject, ...routeDocs(D.reprintReject) }, preHandler: approver }, async (req) =>
        ok(await reprints(req).decide(callerOf(req), id(req), false, (req.body as { note: string }).note)),
      );
    }

    // ── print jobs ──
    app.post('/labels/print-jobs', { schema: { ...V.printCreate, ...routeDocs(D.printCreate) }, preHandler: w }, async (req, reply) =>
      reply.code(201).send(ok(await print(req).create(callerOf(req), req.body as PrintInput))),
    );
    app.get('/labels/print-jobs/:id', { schema: { ...V.printJob, ...routeDocs(D.printJob) }, preHandler: r }, async (req) =>
      ok(await print(req).get(callerOf(req), id(req))),
    );
    app.get('/labels/print-jobs/:id/file', { schema: { ...V.printFile, ...routeDocs(D.printFile) }, preHandler: r }, async (req, reply) => {
      const x = q(req);
      const f = await print(req).file(callerOf(req), id(req), opt(x.format) as 'pdf' | undefined, Number(x.from ?? 0));
      return reply
        .header('content-type', f.type)
        .header('content-disposition', `inline; filename="${f.name}"`)
        .header('cache-control', 'private, max-age=60')
        .send(f.body);
    });
    app.post('/labels/print-jobs/:id/progress', { schema: { ...V.progress, ...routeDocs(D.progress) }, preHandler: w }, async (req) =>
      ok(await print(req).progress(callerOf(req), id(req), req.body as { sent: number; printed: number; error?: string | null })),
    );
    app.post('/labels/print-jobs/:id/retry', { schema: { ...V.printJob, ...routeDocs(D.printRetry) }, preHandler: w }, async (req) =>
      ok(await print(req).retry(callerOf(req), id(req))),
    );
    app.get('/labels/print-settings', { schema: { ...V.settingsQuery, ...routeDocs(D.settings) }, preHandler: r }, async (req) =>
      ok(await print(req).settings(callerOf(req), opt(q(req).warehouseId))),
    );
    app.put('/labels/print-settings', { schema: { ...V.settingsBody, ...routeDocs(D.setSettings) }, preHandler: w }, async (req) =>
      ok(await print(req).setSettings(callerOf(req), opt(q(req).warehouseId), req.body as { print?: PrintSettingsInput; verifyRequired?: boolean })),
    );
    app.get('/labels/print-log', { schema: { ...V.logQuery, ...routeDocs(D.log) }, preHandler: r }, async (req) => {
      const x = q(req);
      return pageBody(
        await print(req).log(callerOf(req), {
          limit: Number(x.limit),
          ...strip({
            warehouseId: opt(x.warehouseId),
            from: opt(x.from),
            to: opt(x.to),
            reprints: x.reprints === undefined ? undefined : x.reprints === true || x.reprints === 'true',
            labelJobId: opt(x.labelJobId),
            cursor: opt(x.cursor),
            status: opt(x.status),
            printerId: opt(x.printerId),
            q: opt(x.q),
            page: x.page === undefined ? undefined : Number(x.page),
          }),
        }),
      );
    });
    app.get('/labels/print-log/kpis', { schema: { ...V.logKpisQuery, ...routeDocs(D.logKpis) }, preHandler: r }, async (req) => {
      const x = q(req);
      return ok(await print(req).kpis(callerOf(req), strip({ warehouseId: opt(x.warehouseId), from: opt(x.from), to: opt(x.to) })));
    });
    app.get('/labels/print-log/export.csv', { schema: { ...V.logCsvQuery, ...routeDocs(D.logCsv) }, preHandler: r }, async (req, reply) => {
      const x = q(req);
      const csv = await print(req).logCsv(callerOf(req), { from: String(x.from), to: String(x.to), ...strip({ warehouseId: opt(x.warehouseId) }) });
      return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="label-print-log.csv"').send(csv);
    });

    // ── vendor barcode maps ──
    app.get('/labels/barcode-maps', { schema: { ...V.mapsQuery, ...routeDocs(D.maps) }, preHandler: r }, async (req) => {
      const x = q(req);
      return pageBody(
        await svc(req).maps({
          limit: Number(x.limit),
          ...strip({ status: opt(x.status), q: opt(x.q), variantId: opt(x.variantId), cursor: opt(x.cursor) }),
        }),
      );
    });
    app.post('/labels/barcode-maps', { schema: { ...V.mapCreate, ...routeDocs(D.mapCreate) }, preHandler: w }, async (req, reply) =>
      reply.code(201).send(ok(await svc(req).createMap(callerOf(req), req.body as { vendorBarcode: string; variantId: string; vendorId?: string | null; note?: string | null }))),
    );
    app.patch('/labels/barcode-maps/:id', { schema: { ...V.mapUpdate, ...routeDocs(D.mapUpdate) }, preHandler: w }, async (req) =>
      ok(await svc(req).updateMap(callerOf(req), id(req), req.body as { expectedVersion: number; variantId?: string; vendorId?: string | null; note?: string | null })),
    );
    app.post('/labels/barcode-maps/:id/retire', { schema: { ...V.mapRetire, ...routeDocs(D.mapRetire) }, preHandler: w }, async (req) =>
      ok(await svc(req).retireMap(callerOf(req), id(req), req.body as { expectedVersion: number; reason: string })),
    );

    // ── one label (parametric routes last) ──
    app.get('/labels/:code', { schema: { ...V.label, ...routeDocs(D.label) }, preHandler: r }, async (req) => ok(await svc(req).label(callerOf(req), code(req))));
    app.get('/labels/:code/history', { schema: { ...V.history, ...routeDocs(D.history) }, preHandler: r }, async (req) =>
      ok(await svc(req).history(callerOf(req), code(req))),
    );
    app.post('/labels/:code/reprint', { schema: { ...V.reprintOne, ...routeDocs(D.reprintOne) }, preHandler: w }, async (req, reply) => {
      const b = { codes: [code(req)], ...(req.body as Omit<ReprintRequestInput, 'codes'>) };
      return reply.code(201).send(ok(aud === 'panel' ? await askReprint(req, b) : await print(req).reprint(callerOf(req), b)));
    });
    app.post('/labels/:code/relabel', { schema: { ...V.relabel, ...routeDocs(D.relabel) }, preHandler: w }, async (req, reply) => {
      const b = req.body as { reasonCode: RelabelReason; remarks: string; format?: 'PDF' | 'ZPL'; printerId?: string };
      // A DAMAGED / UNREADABLE relabel is a reprint of the same code: on the panel it needs approval too.
      if (aud === 'panel' && b.reasonCode !== 'WRONG_DATA')
        return reply.code(201).send(
          ok(
            await askReprint(req, {
              codes: [code(req)],
              reason: `RELABEL ${b.reasonCode}: ${b.remarks}`,
              ...strip({ format: b.format, printerId: b.printerId }),
            }),
          ),
        );
      return reply.code(201).send(ok(await svc(req).relabel(callerOf(req), code(req), b)));
    });
  };
