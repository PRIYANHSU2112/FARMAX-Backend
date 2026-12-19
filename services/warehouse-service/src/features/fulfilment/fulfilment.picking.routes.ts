import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audScan, audWrite, callerOf } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { pickingDocs } from './fulfilment.picking.docs.js';
import * as V from './fulfilment.picking.validation.js';

type Q = Record<string, string | number | boolean | undefined>;
const q = (req: FastifyRequest) => req.query as Q;
const p = (req: FastifyRequest) => req.params as Record<string, string>;
const str = (v: string | number | boolean | undefined) => (v === undefined ? undefined : String(v));
const picking = (req: FastifyRequest) => req.diScope.resolve('fulfilmentPicking');
const waves = (req: FastifyRequest) => req.diScope.resolve('fulfilmentWaves');
const paged = <T>(r: { items: T[]; nextCursor: string | null; limit: number }) => ({
  success: true as const,
  data: r.items,
  meta: { nextCursor: r.nextCursor, limit: r.limit },
});
const pageOf = (req: FastifyRequest) => ({
  limit: Number(q(req).limit ?? 20),
  ...(q(req).cursor === undefined ? {} : { cursor: String(q(req).cursor) }),
});

/** D-75 picking (06) — both audiences. Mounted inside fulfilmentRoutes. */
export const pickingRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = pickingDocs(aud);
    const R = audRead(aud, 'fulfilment.view');
    const W = audWrite(aud, 'fulfilment.manage');
    const S = audWrite(aud, 'fulfilment.supervise');
    const PICK = audWrite(aud, 'inventory.pick');
    const CONF = audWrite(aud, 'warehouse.configure');

    // ── scan pick + short picks ──
    app.post(
      '/fulfilment/shipments/:id/pick/scan',
      {
        schema: { ...V.pickScan, ...routeDocs(D.scan) },
        preHandler: audScan(aud, 'inventory.pick'),
      },
      async (req, reply) =>
        sendIdempotent(req, reply, 'fulfilment.pick-scan', 200, () =>
          picking(req).scan(callerOf(req), p(req).id ?? '', req.body as never),
        ),
    );
    app.post(
      '/fulfilment/shipments/:id/short-picks',
      { schema: { ...V.reportShort, ...routeDocs(D.reportShort) }, preHandler: PICK },
      async (req, reply) =>
        sendIdempotent(req, reply, 'fulfilment.short-pick', 201, () =>
          picking(req).reportShort(callerOf(req), p(req).id ?? '', req.body as never),
        ),
    );
    app.get(
      '/fulfilment/short-picks',
      { schema: { ...V.shortList, ...routeDocs(D.shortList) }, preHandler: R },
      async (req) =>
        paged(
          await picking(req).shortPicks(callerOf(req), {
            warehouseId: str(q(req).warehouseId),
            status: str(q(req).status),
            shipmentId: str(q(req).shipmentId),
            ...pageOf(req),
          }),
        ),
    );
    app.get(
      '/fulfilment/short-picks/:id',
      { schema: { ...V.idParams, ...routeDocs(D.shortGet) }, preHandler: R },
      async (req) => ok(await picking(req).shortPick(callerOf(req), p(req).id ?? '')),
    );
    app.post(
      '/fulfilment/short-picks/:id/reallocate',
      { schema: { ...V.reallocate, ...routeDocs(D.reallocate) }, preHandler: S },
      async (req) =>
        ok(await picking(req).reallocate(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.post(
      '/fulfilment/short-picks/:id/escalate',
      { schema: { ...V.escalate, ...routeDocs(D.escalate) }, preHandler: S },
      async (req) =>
        ok(await picking(req).escalate(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.post(
      '/fulfilment/short-picks/:id/cancel',
      { schema: { ...V.cancelShort, ...routeDocs(D.cancelShort) }, preHandler: PICK },
      async (req) =>
        ok(await picking(req).cancelShort(callerOf(req), p(req).id ?? '', req.body as never)),
    );

    // ── pick lines / path / dashboard ──
    app.get(
      '/fulfilment/tasks/:taskId/pick-lines',
      { schema: { ...V.taskParams, ...routeDocs(D.pickLines) }, preHandler: R },
      async (req) => ok(await picking(req).pickLines(callerOf(req), p(req).taskId ?? '')),
    );
    app.get(
      '/fulfilment/shipments/:id/pick-path',
      { schema: { ...V.idParams, ...routeDocs(D.pickPath) }, preHandler: R },
      async (req) => ok(await picking(req).pickPath(callerOf(req), p(req).id ?? '')),
    );
    app.get(
      '/fulfilment/pnp/summary',
      { schema: { ...V.pnpQuery, ...routeDocs(D.pnpSummary) }, preHandler: R },
      async (req) =>
        ok(
          await picking(req).summary(
            callerOf(req),
            str(q(req).warehouseId),
            q(req).fresh === true,
            {
              ...(q(req).from === undefined ? {} : { from: String(q(req).from) }),
              ...(q(req).to === undefined ? {} : { to: String(q(req).to) }),
            },
          ),
        ),
    );
    app.get(
      '/fulfilment/processing/by-zone',
      { schema: { ...V.whQuery, ...routeDocs(D.byZone) }, preHandler: R },
      async (req) => ok(await picking(req).byZone(callerOf(req), str(q(req).warehouseId))),
    );
    app.get(
      '/fulfilment/scans/recent',
      { schema: { ...V.scansQuery, ...routeDocs(D.scans) }, preHandler: R },
      async (req) =>
        paged(
          await picking(req).recentScans(callerOf(req), {
            warehouseId: str(q(req).warehouseId),
            stage: str(q(req).stage),
            ...pageOf(req),
          }),
        ),
    );

    // ── waves ──
    app.get(
      '/fulfilment/waves/eligible',
      { schema: { ...V.eligibleQuery, ...routeDocs(D.eligible) }, preHandler: R },
      async (req) =>
        ok(
          await waves(req).eligible(callerOf(req), {
            warehouseId: String(q(req).warehouseId),
            routeId: str(q(req).routeId),
            priority: str(q(req).priority),
            dueBefore:
              q(req).dueBefore === undefined
                ? undefined
                : new Date(String(q(req).dueBefore)).toISOString(),
            cold: q(req).cold as boolean | undefined,
            limit: Number(q(req).limit ?? 100),
          }),
        ),
    );
    app.get(
      '/fulfilment/waves',
      { schema: { ...V.waveList, ...routeDocs(D.waveList) }, preHandler: R },
      async (req) =>
        paged(
          await waves(req).list(callerOf(req), {
            warehouseId: str(q(req).warehouseId),
            status: str(q(req).status),
            ...pageOf(req),
          }),
        ),
    );
    app.post(
      '/fulfilment/waves',
      { schema: { ...V.waveCreate, ...routeDocs(D.waveCreate) }, preHandler: W },
      async (req, reply) =>
        sendIdempotent(req, reply, 'fulfilment.wave-create', 201, () =>
          waves(req).create(callerOf(req), req.body as never),
        ),
    );
    app.get(
      '/fulfilment/waves/:id',
      { schema: { ...V.idParams, ...routeDocs(D.waveGet) }, preHandler: R },
      async (req) => ok(await waves(req).get(callerOf(req), p(req).id ?? '')),
    );
    app.get(
      '/fulfilment/waves/:id/pick-path',
      { schema: { ...V.wavePathQuery, ...routeDocs(D.wavePath) }, preHandler: R },
      async (req) =>
        ok(await waves(req).pickPath(callerOf(req), p(req).id ?? '', str(q(req).zoneId))),
    );
    app.post(
      '/fulfilment/waves/:id/release',
      { schema: { ...V.waveRelease, ...routeDocs(D.waveRelease) }, preHandler: S },
      async (req) =>
        ok(await waves(req).release(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.post(
      '/fulfilment/waves/:id/close',
      { schema: { ...V.waveClose, ...routeDocs(D.waveClose) }, preHandler: S },
      async (req) => ok(await waves(req).close(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.post(
      '/fulfilment/waves/:id/cancel',
      { schema: { ...V.waveClose, ...routeDocs(D.waveCancel) }, preHandler: S },
      async (req) => ok(await waves(req).cancel(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.patch(
      '/fulfilment/waves/:id/zones/:zoneId',
      { schema: { ...V.waveZone, ...routeDocs(D.waveZone) }, preHandler: S },
      async (req) =>
        ok(
          await waves(req).setZone(
            callerOf(req),
            p(req).id ?? '',
            p(req).zoneId ?? '',
            req.body as never,
          ),
        ),
    );
    app.post(
      '/fulfilment/waves/:id/slots',
      { schema: { ...V.waveSlots, ...routeDocs(D.waveSlots) }, preHandler: W },
      async (req) =>
        ok(await waves(req).assignSlots(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.post(
      '/fulfilment/waves/:id/consolidate',
      { schema: { ...V.waveConsolidate, ...routeDocs(D.waveConsolidate) }, preHandler: W },
      async (req) =>
        ok(await waves(req).consolidate(callerOf(req), p(req).id ?? '', (req.body ?? {}) as never)),
    );

    // ── carts / put-walls ──
    app.get(
      '/fulfilment/pick-containers',
      { schema: { ...V.containerList, ...routeDocs(D.containerList) }, preHandler: R },
      async (req) =>
        ok(
          await waves(req).containers(callerOf(req), {
            warehouseId: str(q(req).warehouseId),
            type: str(q(req).type),
            active: q(req).active as boolean | undefined,
          }),
        ),
    );
    app.get(
      '/fulfilment/pick-containers/:id',
      { schema: { ...V.idParams, ...routeDocs(D.containerGet) }, preHandler: R },
      async (req) => ok(await waves(req).container(callerOf(req), p(req).id ?? '')),
    );
    app.post(
      '/fulfilment/pick-containers',
      { schema: { ...V.containerCreate, ...routeDocs(D.containerCreate) }, preHandler: CONF },
      async (req, reply) =>
        sendIdempotent(req, reply, 'fulfilment.container-create', 201, () =>
          waves(req).createContainer(callerOf(req), req.body as never),
        ),
    );
    app.patch(
      '/fulfilment/pick-containers/:id',
      { schema: { ...V.containerPatch, ...routeDocs(D.containerPatch) }, preHandler: CONF },
      async (req) =>
        ok(await waves(req).patchContainer(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.post(
      '/fulfilment/pick-containers/:id/slots/:slotNo/empty',
      { schema: { ...V.slotEmpty, ...routeDocs(D.slotEmpty) }, preHandler: S },
      async (req) =>
        ok(
          await waves(req).emptySlot(
            callerOf(req),
            p(req).id ?? '',
            Number(p(req).slotNo),
            (req.body ?? {}) as never,
          ),
        ),
    );
  };
