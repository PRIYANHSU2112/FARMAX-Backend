import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf, rateLimit } from '../../middleware/guards.js';
import { pageBody } from '../../middleware/paging.js';
import { countsDocs } from './counts.docs.js';
import type { CountSettings } from './counts.rules.js';
import type { CreateCountInput, ScheduleInput, SubmitInput } from './counts.service.js';
import * as V from './counts.validation.js';

type Q = Record<string, string | number | string[] | undefined>;
const svc = (req: FastifyRequest) => req.diScope.resolve('countsService');
const id = (req: FastifyRequest) => (req.params as { id: string }).id;
const q = (req: FastifyRequest) => req.query as Q;
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed body reads (Joi validated)
const body = <T>(req: FastifyRequest) => req.body as T;
const key = (req: FastifyRequest) => String(req.headers['idempotency-key']);
const opt = (v: Q[string]) => (v === undefined ? undefined : String(v));
const strip = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
const created = (reply: FastifyReply, data: unknown) => reply.code(201).send({ success: true, data });

/** D-74 W13 cycle count (`/counts/*`). Panel `/wms` and admin `/admin/wms` share handlers. */
export const countsRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = countsDocs(aud);
    const r = audRead(aud, 'inventory.view');
    const manage = audWrite(aud, 'counts.manage');
    const countW = audWrite(aud, 'counts.count');
    const countScan = aud === 'admin' ? countW : [...countW, rateLimit('scan', 10, 1)];
    const configure = audWrite(aud, 'inventory.configure');

    app.get('/counts/kpis', { schema: { ...V.whQuery, ...routeDocs(D.kpis) }, preHandler: r }, async (req) =>
      ok(await svc(req).kpis(callerOf(req), opt(q(req).warehouseId))),
    );
    app.get('/counts', { schema: { ...V.list, ...routeDocs(D.list) }, preHandler: r }, async (req) => {
      const x = q(req);
      return pageBody(
        await svc(req).list(callerOf(req), {
          limit: Number(x.limit),
          ...strip({
            warehouseId: opt(x.warehouseId),
            status: opt(x.status),
            abcClass: opt(x.abcClass),
            q: opt(x.q),
            from: opt(x.from),
            to: opt(x.to),
            zoneId: opt(x.zoneId),
            categoryId: opt(x.categoryId),
            cursor: opt(x.cursor),
            page: x.page === undefined ? undefined : Number(x.page),
          }),
        }),
      );
    });
    app.post('/counts', { schema: { ...V.create, ...routeDocs(D.create) }, preHandler: manage }, async (req, reply) =>
      created(reply, await svc(req).create(callerOf(req), body<CreateCountInput>(req), key(req))),
    );
    app.get('/counts/freeze-preview', { schema: { ...V.freezePreview, ...routeDocs(D.freezePreview) }, preHandler: r }, async (req) => {
      const x = q(req);
      const bins = x.binIds === undefined ? undefined : ([] as string[]).concat(x.binIds as string | string[]);
      return ok(await svc(req).freezePreview(callerOf(req), strip({ countId: opt(x.countId), warehouseId: opt(x.warehouseId), binIds: bins })));
    });
    app.get('/counts/settings', { schema: { ...V.whQuery, ...routeDocs(D.settings) }, preHandler: r }, async (req) =>
      ok(await svc(req).settings(opt(q(req).warehouseId))),
    );
    app.put('/counts/settings', { schema: { ...V.settings, ...routeDocs(D.setSettings) }, preHandler: configure }, async (req) =>
      ok(await svc(req).setSettings(callerOf(req), body<Partial<CountSettings>>(req))),
    );
    app.get('/counts/schedules', { schema: { ...V.schedules, ...routeDocs(D.schedules) }, preHandler: r }, async (req) =>
      ok(await svc(req).schedules(callerOf(req), strip({ warehouseId: opt(q(req).warehouseId), month: opt(q(req).month) }))),
    );
    app.post('/counts/schedules', { schema: { ...V.createSchedule, ...routeDocs(D.createSchedule) }, preHandler: manage }, async (req, reply) =>
      created(reply, await svc(req).createSchedule(callerOf(req), body<ScheduleInput>(req))),
    );
    app.put('/counts/schedules/:id', { schema: { ...V.updateSchedule, ...routeDocs(D.updateSchedule) }, preHandler: manage }, async (req) =>
      ok(await svc(req).updateSchedule(callerOf(req), id(req), body<Partial<ScheduleInput> & { expectedVersion: number }>(req))),
    );

    app.get('/counts/:id', { schema: { ...V.byId, ...routeDocs(D.detail) }, preHandler: r }, async (req) => ok(await svc(req).detail(callerOf(req), id(req))));
    app.post('/counts/:id/assign', { schema: { ...V.assign, ...routeDocs(D.assign) }, preHandler: manage }, async (req) =>
      ok(await svc(req).assign(callerOf(req), id(req), body<{ counterId?: string; counterIds?: string[]; remarks?: string }>(req))),
    );
    // D-78 D6: pause / resume the count session (a counter of the count, or counts.manage).
    app.post('/counts/:id/pause', { schema: { ...V.pause, ...routeDocs(D.pause) }, preHandler: countW }, async (req) =>
      ok(await svc(req).pause(callerOf(req), id(req), body<{ reason: string }>(req).reason)),
    );
    app.post('/counts/:id/resume', { schema: { ...V.byId, ...routeDocs(D.resume) }, preHandler: countW }, async (req) =>
      ok(await svc(req).resume(callerOf(req), id(req))),
    );
    // D-78 N14: count history of one SKU (the counts feature owns the count tables).
    app.get('/stock/products/:variantId/counts', { schema: { ...V.productHistory, ...routeDocs(D.productHistory) }, preHandler: r }, async (req) =>
      ok(
        await svc(req).productHistory(callerOf(req), (req.params as { variantId: string }).variantId, {
          limit: Number(q(req).limit),
          ...strip({ warehouseId: opt(q(req).warehouseId) }),
        }),
      ),
    );
    app.post('/counts/:id/freeze', { schema: { ...V.freeze, ...routeDocs(D.freeze) }, preHandler: manage }, async (req) =>
      ok(await svc(req).freeze(callerOf(req), id(req), body<{ remarks?: string }>(req).remarks)),
    );
    app.post('/counts/:id/unfreeze', { schema: { ...V.unfreeze, ...routeDocs(D.unfreeze) }, preHandler: manage }, async (req) =>
      ok(await svc(req).unfreeze(callerOf(req), id(req), body<{ remarks: string }>(req).remarks)),
    );
    app.post('/counts/:id/cancel', { schema: { ...V.cancel, ...routeDocs(D.cancel) }, preHandler: manage }, async (req) =>
      ok(await svc(req).cancel(callerOf(req), id(req), body<{ reason: string }>(req).reason)),
    );
    app.get('/counts/:id/lines', { schema: { ...V.byId, ...routeDocs(D.lines) }, preHandler: r }, async (req) => ok(await svc(req).lines(callerOf(req), id(req))));
    app.put('/counts/:id/progress', { schema: { ...V.progress, ...routeDocs(D.progress) }, preHandler: countW }, async (req) =>
      ok(await svc(req).progress(callerOf(req), id(req), body<{ lines: { lineId: string; countedQty: number }[] }>(req).lines)),
    );
    app.post('/counts/:id/submit', { schema: { ...V.submit, ...routeDocs(D.submit) }, preHandler: countScan }, async (req) =>
      ok(await svc(req).submit(callerOf(req), id(req), body<SubmitInput>(req), key(req))),
    );
    app.get('/counts/:id/variance', { schema: { ...V.byId, ...routeDocs(D.variance) }, preHandler: r }, async (req) =>
      ok(await svc(req).variance(callerOf(req), id(req))),
    );
    app.post('/counts/:id/recount', { schema: { ...V.recount, ...routeDocs(D.recount) }, preHandler: manage }, async (req, reply) =>
      created(reply, await svc(req).recount(callerOf(req), id(req), body<{ lineIds?: string[]; counterId: string; remarks?: string }>(req))),
    );
    app.post('/counts/:id/recounts/:rcId/submit', { schema: { ...V.submitRecount, ...routeDocs(D.submitRecount) }, preHandler: countW }, async (req) =>
      ok(
        await svc(req).submitRecount(
          callerOf(req),
          id(req),
          (req.params as { rcId: string }).rcId,
          body<{ lines: { lineId: string; countedQty: number }[]; mediaIds?: string[]; remarks?: string }>(req),
        ),
      ),
    );
  };
