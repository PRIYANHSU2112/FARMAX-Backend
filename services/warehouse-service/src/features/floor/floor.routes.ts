import { AUTH_ADMIN } from '../../docs/shared.js';
import { approvalSlaDocs } from '@farmx/common/metrics';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import {
  type Audience,
  audRead,
  audWrite,
  callerOf,
  rateLimit,
  staffRead,
  staffWrite,
} from '../../middleware/guards.js';
import { pageBody } from '../../middleware/paging.js';
import { STRATEGY_DOCS, floorDocs } from './floor.docs.js';
import type { BinExceptionType, Priority, StrategyRule } from './floor.rules.js';
import * as V from './floor.validation.js';

type Q = Record<string, string | number | boolean | undefined>;
type B = Record<string, unknown>;
const putaway = (req: FastifyRequest) => req.diScope.resolve('floorPutaway');
const moves = (req: FastifyRequest) => req.diScope.resolve('floorMoves');
const floor = (req: FastifyRequest) => req.diScope.resolve('floorService');
const storage = (req: FastifyRequest) => req.diScope.resolve('floorStorage');
const id = (req: FastifyRequest) => (req.params as { id: string }).id;
const binId = (req: FastifyRequest) => (req.params as { binId: string }).binId;
const q = (req: FastifyRequest) => req.query as Q;
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed body reads (Joi validated)
const body = <T = B>(req: FastifyRequest) => req.body as T;
const key = (req: FastifyRequest) => String(req.headers['idempotency-key']);
const opt = (v: string | number | boolean | undefined) => (v === undefined ? undefined : String(v));
const strip = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
const created = (reply: FastifyReply, data: unknown) =>
  reply.code(201).send({ success: true, data });

/**
 * D-74 W8 floor: put-away (`/putaway/*`), replenishment (`/replenishment/*`), bin transfers
 * (`/bin-transfers/*`), storage screens (`/storage/*`) and my tasks (`/floor/*`). Panel `/wms`
 * and admin `/admin/wms` share handlers.
 */
export const floorRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = floorDocs(aud);
    const r = audRead(aud, 'inventory.view');
    const recv = audWrite(aud, 'inventory.receive');
    const scanW = aud === 'admin' ? recv : [...recv, rateLimit('scan', 10, 1)];
    const assignW = audWrite(aud, 'putaway.assign');
    const approveW = audWrite(aud, 'putaway.approve');
    const moveW = audWrite(aud, 'floor.move');
    const moveScan = aud === 'admin' ? moveW : [...moveW, rateLimit('scan', 10, 1)];

    // ── put-away ──
    app.get(
      '/putaway/tasks',
      { schema: { ...V.taskList, ...routeDocs(D.list) }, preHandler: r },
      async (req) => {
        const x = q(req);
        return pageBody(
          await putaway(req).list(callerOf(req), {
            limit: Number(x.limit),
            ...strip({
              warehouseId: opt(x.warehouseId),
              status: opt(x.status),
              storageClass: opt(x.storageClass),
              receiptId: opt(x.receiptId),
              batchNo: opt(x.batchNo),
              assigneeId: opt(x.assigneeId),
              receiptDate: opt(x.receiptDate),
              cursor: opt(x.cursor),
              q: opt(x.q),
              grnNo: opt(x.grnNo),
              page: x.page === undefined ? undefined : Number(x.page),
            }),
          }),
        );
      },
    );
    app.get(
      '/putaway/tasks/summary',
      { schema: { ...V.summaryQuery, ...routeDocs(D.summary) }, preHandler: r },
      async (req) => ok(await putaway(req).summary(callerOf(req), opt(q(req).warehouseId))),
    );
    app.post(
      '/putaway/tasks',
      { schema: { ...V.createPutaway, ...routeDocs(D.create) }, preHandler: assignW },
      async (req, reply) =>
        created(
          reply,
          await putaway(req).create(
            callerOf(req),
            body<{ receiptId: string; lineNo: number }>(req),
          ),
        ),
    );
    app.get(
      '/putaway/tasks/:id',
      { schema: { ...V.taskId, ...routeDocs(D.detail) }, preHandler: r },
      async (req) => ok(await putaway(req).detail(callerOf(req), id(req))),
    );
    app.patch(
      '/putaway/tasks/:id',
      { schema: { ...V.assign, ...routeDocs(D.assign) }, preHandler: assignW },
      async (req) =>
        ok(
          await putaway(req).assign(
            callerOf(req),
            id(req),
            body<{
              assigneeId?: string;
              priority?: Priority;
              expectedVersion: number;
              dueAt?: string | null;
              note?: string | null;
            }>(req),
          ),
        ),
    );
    app.post(
      '/putaway/tasks/:id/start',
      { schema: { ...V.taskId, ...routeDocs(D.start) }, preHandler: recv },
      async (req) => ok(await putaway(req).start(callerOf(req), id(req))),
    );
    app.post(
      '/putaway/tasks/:id/cancel',
      { schema: { ...V.cancel, ...routeDocs(D.cancel) }, preHandler: assignW },
      async (req) =>
        ok(await putaway(req).cancel(callerOf(req), id(req), body<{ reason: string }>(req).reason)),
    );
    app.post(
      '/putaway/tasks/:id/scan',
      { schema: { ...V.scan, ...routeDocs(D.scan) }, preHandler: scanW },
      async (req) =>
        ok(
          await putaway(req).scan(
            callerOf(req),
            id(req),
            body<{ code: string; method: 'SCAN' | 'MANUAL'; reasonCode?: string }>(req),
          ),
        ),
    );
    app.post(
      '/putaway/tasks/:id/suggest',
      { schema: { ...V.taskId, ...routeDocs(D.suggest) }, preHandler: recv },
      async (req) => ok(await putaway(req).suggest(callerOf(req), id(req))),
    );
    app.get(
      '/putaway/tasks/:id/bins',
      { schema: { ...V.binsQuery, ...routeDocs(D.bins) }, preHandler: r },
      async (req) => ok(await putaway(req).bins(callerOf(req), id(req), Number(q(req).limit))),
    );
    app.post(
      '/putaway/tasks/:id/allocate',
      { schema: { ...V.allocate, ...routeDocs(D.allocate) }, preHandler: recv },
      async (req) =>
        ok(await putaway(req).allocate(callerOf(req), id(req), body<{ binId: string }>(req).binId)),
    );
    app.post(
      '/putaway/tasks/:id/approvals',
      { schema: { ...V.requestApproval, ...routeDocs(D.requestApproval) }, preHandler: recv },
      async (req, reply) =>
        created(
          reply,
          await putaway(req).requestApproval(
            callerOf(req),
            id(req),
            body<{
              type: 'OVERRIDE' | 'DEVIATION';
              binId: string;
              reasonCode: string;
              note?: string;
            }>(req),
          ),
        ),
    );
    app.post(
      '/putaway/tasks/:id/verify-bin',
      { schema: { ...V.verifyBin, ...routeDocs(D.verifyBin) }, preHandler: scanW },
      async (req) =>
        ok(
          await putaway(req).verifyBin(
            callerOf(req),
            id(req),
            body<{ binCode: string; method: 'SCAN' | 'MANUAL'; reasonCode?: string }>(req),
          ),
        ),
    );
    app.get(
      '/putaway/tasks/:id/preview',
      { schema: { ...V.taskId, ...routeDocs(D.preview) }, preHandler: r },
      async (req) => ok(await putaway(req).preview(callerOf(req), id(req))),
    );
    app.post(
      '/putaway/tasks/:id/confirm',
      { schema: { ...V.confirm, ...routeDocs(D.confirm) }, preHandler: recv },
      async (req) =>
        ok(
          await putaway(req).confirm(
            callerOf(req),
            id(req),
            body<{ expectedVersion: number }>(req),
            key(req),
          ),
        ),
    );
    if (aud === 'admin')
      app.get<{ Querystring: StatsRange }>(
        '/putaway/approvals/sla',
        {
          schema: {
            querystring: statsQuery(),
            ...routeDocs(
              approvalSlaDocs({
                tag: D.approvals.tag,
                queue: 'put-away overrides',
                permission: 'inventory.view',
                auth: AUTH_ADMIN,
                rule: 'Entry = a put-away override is asked; decision = approved or rejected (cancelled ones are left out). SLA one working day.',
              }),
            ),
          },
          preHandler: r,
        },
        async (req) =>
          ok(
            await putaway(req).approvalSla(
              callerOf(req),
              req.query,
              req.diScope.resolve('config').SLA_HOLIDAYS,
            ),
          ),
      );
    app.get(
      '/putaway/approvals',
      { schema: { ...V.approvalList, ...routeDocs(D.approvals) }, preHandler: r },
      async (req) => {
        const x = q(req);
        return pageBody(
          await putaway(req).approvals(callerOf(req), {
            limit: Number(x.limit),
            ...strip({
              warehouseId: opt(x.warehouseId),
              status: opt(x.status),
              cursor: opt(x.cursor),
            }),
          }),
        );
      },
    );
    app.get(
      '/putaway/approvals/:id',
      { schema: { ...V.approvalId, ...routeDocs(D.approval) }, preHandler: r },
      async (req) => ok(await putaway(req).approval(callerOf(req), id(req))),
    );
    app.post(
      '/putaway/approvals/:id/approve',
      { schema: { ...V.decide, ...routeDocs(D.approve) }, preHandler: approveW },
      async (req) =>
        ok(
          await putaway(req).decide(
            callerOf(req),
            id(req),
            true,
            body<{ note?: string } | undefined>(req)?.note,
          ),
        ),
    );
    app.post(
      '/putaway/approvals/:id/reject',
      { schema: { ...V.reject, ...routeDocs(D.reject) }, preHandler: approveW },
      async (req) =>
        ok(
          await putaway(req).decide(
            callerOf(req),
            id(req),
            false,
            body<{ note: string }>(req).note,
          ),
        ),
    );
    app.get(
      '/putaway/strategy',
      { schema: { ...V.strategyQuery, ...routeDocs(D.strategy) }, preHandler: r },
      async (req) => ok(await floor(req).strategy(callerOf(req), String(q(req).warehouseId))),
    );

    // ── my tasks ──
    app.get(
      '/floor/my-tasks',
      { schema: { ...V.myQuery, ...routeDocs(D.myTasks) }, preHandler: r },
      async (req) => ok(await floor(req).myTasks(callerOf(req), opt(q(req).warehouseId))),
    );
    app.get(
      '/floor/my-stats',
      { schema: { ...V.myQuery, ...routeDocs(D.myStats) }, preHandler: r },
      async (req) => ok(await floor(req).myStats(callerOf(req), opt(q(req).warehouseId))),
    );

    // ── replenishment ──
    app.get(
      '/replenishment/tasks',
      { schema: { ...V.moveList, ...routeDocs(D.rpList) }, preHandler: r },
      async (req) => {
        const x = q(req);
        return pageBody(
          await moves(req).list(callerOf(req), 'REPLENISH', {
            limit: Number(x.limit),
            ...strip({
              warehouseId: opt(x.warehouseId),
              status: opt(x.status),
              cursor: opt(x.cursor),
            }),
          }),
        );
      },
    );
    app.post(
      '/replenishment/tasks',
      { schema: { ...V.createReplenish, ...routeDocs(D.rpCreate) }, preHandler: moveW },
      async (req, reply) =>
        created(reply, await moves(req).createReplenish(callerOf(req), body<never>(req), key(req))),
    );
    app.get(
      '/replenishment/tasks/:id',
      { schema: { ...V.taskId, ...routeDocs(D.rpGet) }, preHandler: r },
      async (req) => ok(await moves(req).get(callerOf(req), 'REPLENISH', id(req))),
    );
    app.post(
      '/replenishment/tasks/:id/scan-source',
      { schema: { ...V.scanSource, ...routeDocs(D.rpScanSource) }, preHandler: moveScan },
      async (req) =>
        ok(
          await moves(req).scanSource(
            callerOf(req),
            'REPLENISH',
            id(req),
            body<{ binCode: string; codes?: string[] }>(req),
          ),
        ),
    );
    app.post(
      '/replenishment/tasks/:id/scan-destination',
      { schema: { ...V.scanDest, ...routeDocs(D.rpScanDest) }, preHandler: moveScan },
      async (req) =>
        ok(
          await moves(req).scanDestination(
            callerOf(req),
            'REPLENISH',
            id(req),
            body<{ binCode: string }>(req),
          ),
        ),
    );
    app.post(
      '/replenishment/tasks/:id/complete',
      { schema: { ...V.complete, ...routeDocs(D.rpComplete) }, preHandler: moveW },
      async (req) =>
        ok(
          await moves(req).complete(
            callerOf(req),
            'REPLENISH',
            id(req),
            body<{ qty?: number } | undefined>(req) ?? {},
            key(req),
          ),
        ),
    );
    app.post(
      '/replenishment/tasks/:id/cancel',
      { schema: { ...V.cancel, ...routeDocs(D.rpCancel) }, preHandler: moveW },
      async (req) =>
        ok(
          await moves(req).cancel(
            callerOf(req),
            'REPLENISH',
            id(req),
            body<{ reason: string }>(req).reason,
          ),
        ),
    );

    // ── bin transfer ──
    app.get(
      '/bin-transfers',
      { schema: { ...V.btList, ...routeDocs(D.btList) }, preHandler: r },
      async (req) => {
        const x = q(req);
        return pageBody(
          await moves(req).list(callerOf(req), 'BIN_TRANSFER', {
            limit: Number(x.limit),
            ...strip({
              warehouseId: opt(x.warehouseId),
              status: opt(x.status),
              from: opt(x.from),
              to: opt(x.to),
              cursor: opt(x.cursor),
              page: x.page === undefined ? undefined : Number(x.page),
            }),
          }),
        );
      },
    );
    app.post(
      '/bin-transfers',
      { schema: { ...V.createTransfer, ...routeDocs(D.btCreate) }, preHandler: moveW },
      async (req, reply) =>
        created(reply, await moves(req).createTransfer(callerOf(req), body<never>(req), key(req))),
    );
    app.get(
      '/bin-transfers/:id',
      { schema: { ...V.taskId, ...routeDocs(D.btGet) }, preHandler: r },
      async (req) => ok(await moves(req).get(callerOf(req), 'BIN_TRANSFER', id(req))),
    );
    app.post(
      '/bin-transfers/:id/scan-source',
      { schema: { ...V.scanSource, ...routeDocs(D.btScanSource) }, preHandler: moveScan },
      async (req) =>
        ok(
          await moves(req).scanSource(
            callerOf(req),
            'BIN_TRANSFER',
            id(req),
            body<{ binCode: string; codes?: string[] }>(req),
          ),
        ),
    );
    app.post(
      '/bin-transfers/:id/scan-destination',
      { schema: { ...V.scanDest, ...routeDocs(D.btScanDest) }, preHandler: moveScan },
      async (req) =>
        ok(
          await moves(req).scanDestination(
            callerOf(req),
            'BIN_TRANSFER',
            id(req),
            body<{ binCode: string }>(req),
          ),
        ),
    );
    app.post(
      '/bin-transfers/:id/confirm',
      { schema: { ...V.complete, ...routeDocs(D.btConfirm) }, preHandler: moveW },
      async (req) =>
        ok(
          await moves(req).complete(
            callerOf(req),
            'BIN_TRANSFER',
            id(req),
            body<{ qty?: number } | undefined>(req) ?? {},
            key(req),
          ),
        ),
    );
    app.post(
      '/bin-transfers/:id/cancel',
      { schema: { ...V.cancel, ...routeDocs(D.btCancel) }, preHandler: moveW },
      async (req) =>
        ok(
          await moves(req).cancel(
            callerOf(req),
            'BIN_TRANSFER',
            id(req),
            body<{ reason: string }>(req).reason,
          ),
        ),
    );

    // ── storage screens ──
    app.get(
      '/storage/grid',
      { schema: { ...V.gridQuery, ...routeDocs(D.grid) }, preHandler: r },
      async (req) => {
        const x = q(req);
        return ok(
          await storage(req).grid(callerOf(req), String(x.warehouseId), {
            ...strip({ zoneId: opt(x.zoneId), purpose: opt(x.purpose), q: opt(x.q) }),
            fresh: x.fresh === true,
          }),
        );
      },
    );
    app.get(
      '/storage/bins/:binId',
      { schema: { ...V.binId, ...routeDocs(D.bin) }, preHandler: r },
      async (req) => ok(await storage(req).bin(callerOf(req), binId(req))),
    );
    app.get(
      '/storage/bins/:binId/history',
      { schema: { ...V.binHistory, ...routeDocs(D.binHistory) }, preHandler: r },
      async (req) => {
        const x = q(req);
        return pageBody(
          await storage(req).history(callerOf(req), binId(req), {
            limit: Number(x.limit),
            ...strip({
              from: opt(x.from),
              to: opt(x.to),
              cursor: opt(x.cursor),
              page: x.page === undefined ? undefined : Number(x.page),
            }),
          }),
        );
      },
    );
    app.get(
      '/storage/bins/:binId/capacity',
      { schema: { ...V.binId, ...routeDocs(D.capacity) }, preHandler: r },
      async (req) => ok(await storage(req).capacity(callerOf(req), binId(req))),
    );
    app.patch(
      '/storage/bins/:binId/capacity',
      {
        schema: { ...V.capacityPatch, ...routeDocs(D.setCapacity) },
        preHandler: audWrite(aud, 'warehouse.configure'),
      },
      async (req) =>
        ok(await storage(req).setCapacity(callerOf(req), binId(req), body<never>(req))),
    );
    app.post(
      '/storage/bins/:binId/exceptions',
      {
        schema: { ...V.binException, ...routeDocs(D.binException) },
        preHandler: audWrite(aud, 'inventory.exception_raise'),
      },
      async (req, reply) =>
        created(
          reply,
          await storage(req).raiseException(
            callerOf(req),
            binId(req),
            body<{ type: BinExceptionType; note: string; mediaIds?: string[] }>(req),
          ),
        ),
    );
  };

/** Setup `/admin/warehouses/:id/putaway-strategy` (02.98–02.102). */
export const strategySetupRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/:id/putaway-strategy',
    {
      schema: { ...V.strategySetup, ...routeDocs(STRATEGY_DOCS.get) },
      preHandler: staffRead('warehouse.view'),
    },
    async (req) => ok(await floor(req).strategy(callerOf(req), id(req), 'warehouse.view')),
  );
  app.put(
    '/:id/putaway-strategy',
    {
      schema: { ...V.strategyPut, ...routeDocs(STRATEGY_DOCS.put) },
      preHandler: staffWrite('warehouse.configure'),
    },
    async (req) =>
      ok(
        await floor(req).setStrategy(
          callerOf(req),
          id(req),
          body<{ expectedVersion: number; rules: StrategyRule[] }>(req),
        ),
      ),
  );
};
