import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audScan, audWrite, callerOf } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { packingDocs } from './fulfilment.packing.docs.js';
import * as V from './fulfilment.packing.validation.js';

type Q = Record<string, string | number | boolean | undefined>;
const q = (req: FastifyRequest) => req.query as Q;
const p = (req: FastifyRequest) => req.params as Record<string, string>;
const str = (v: string | number | boolean | undefined) => (v === undefined ? undefined : String(v));
const kind = (v: string | number | boolean | undefined) =>
  str(v) as 'CONTAINER' | 'CONSUMABLE' | undefined;
const packing = (req: FastifyRequest) => req.diScope.resolve('fulfilmentPacking');
const setup = (req: FastifyRequest) => req.diScope.resolve('fulfilmentPackingSetup');
const paged = <T>(r: { items: T[]; nextCursor: string | null; limit: number }) => ({
  success: true as const,
  data: r.items,
  meta: { nextCursor: r.nextCursor, limit: r.limit },
});

/** D-75 packing (06.06–06.40) — both audiences. Mounted inside fulfilmentRoutes. */
export const packingRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = packingDocs(aud);
    const R = audRead(aud, 'fulfilment.view');
    const W = audWrite(aud, 'fulfilment.manage');
    const S = audWrite(aud, 'fulfilment.supervise');
    const CONF = audWrite(aud, 'warehouse.configure');
    const RQ = audWrite(aud, 'inventory.restock_request');

    // ── pack flow ──
    app.get(
      '/fulfilment/shipments/:id/packing',
      { schema: { ...V.idParams, ...routeDocs(D.view) }, preHandler: R },
      async (req) => ok(await packing(req).view(callerOf(req), p(req).id ?? '')),
    );
    app.post(
      '/fulfilment/shipments/:id/pack/scan',
      {
        schema: { ...V.packScan, ...routeDocs(D.scan) },
        preHandler: audScan(aud, 'fulfilment.manage'),
      },
      async (req, reply) =>
        sendIdempotent(req, reply, 'fulfilment.pack-scan', 200, () =>
          packing(req).scan(callerOf(req), p(req).id ?? '', req.body as never),
        ),
    );
    app.put(
      '/fulfilment/shipments/:id/packages',
      { schema: { ...V.savePackages, ...routeDocs(D.savePackages) }, preHandler: W },
      async (req) =>
        ok(await packing(req).savePackages(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.post(
      '/fulfilment/shipments/:id/packages/:packageId/verify',
      { schema: { ...V.verifyPackage, ...routeDocs(D.verify) }, preHandler: W },
      async (req) =>
        ok(
          await packing(req).verify(
            callerOf(req),
            p(req).id ?? '',
            p(req).packageId ?? '',
            req.body as never,
          ),
        ),
    );
    app.post(
      '/fulfilment/shipments/:id/pack/complete',
      { schema: { ...V.packComplete, ...routeDocs(D.complete) }, preHandler: W },
      async (req, reply) =>
        sendIdempotent(req, reply, 'fulfilment.pack-complete', 200, () =>
          packing(req).complete(callerOf(req), p(req).id ?? '', req.body ?? {}),
        ),
    );
    app.get(
      '/fulfilment/shipments/:id/cartonisation',
      { schema: { ...V.idParams, ...routeDocs(D.cartonisation) }, preHandler: R },
      async (req) => ok(await packing(req).cartonisation(callerOf(req), p(req).id ?? '')),
    );
    app.post(
      '/fulfilment/shipments/:id/cartonisation/apply',
      { schema: { ...V.cartonApply, ...routeDocs(D.cartonApply) }, preHandler: W },
      async (req) =>
        ok(
          await packing(req).applyCartonisation(
            callerOf(req),
            p(req).id ?? '',
            (req.body ?? {}) as never,
          ),
        ),
    );
    app.get(
      '/fulfilment/shipments/:id/manifest.pdf',
      { schema: { ...V.idParams, ...routeDocs(D.deliveryNote) }, preHandler: R },
      async (req, reply) => {
        const f = await packing(req).deliveryNote(callerOf(req), p(req).id ?? '');
        return reply
          .header('content-type', 'application/pdf')
          .header('content-disposition', `inline; filename="${f.name}.pdf"`)
          .header('cache-control', 'private, max-age=60')
          .send(f.file);
      },
    );

    // ── stations ──
    app.get(
      '/fulfilment/pack-stations',
      { schema: { ...V.stationList, ...routeDocs(D.stations) }, preHandler: R },
      async (req) =>
        ok(
          await setup(req).stations(callerOf(req), {
            warehouseId: str(q(req).warehouseId),
            active: q(req).active as boolean | undefined,
          }),
        ),
    );
    app.post(
      '/fulfilment/pack-stations',
      { schema: { ...V.stationCreate, ...routeDocs(D.stationCreate) }, preHandler: CONF },
      async (req, reply) =>
        sendIdempotent(req, reply, 'fulfilment.pack-station-create', 201, () =>
          setup(req).createStation(callerOf(req), req.body as never),
        ),
    );
    app.patch(
      '/fulfilment/pack-stations/:id',
      { schema: { ...V.stationPatch, ...routeDocs(D.stationPatch) }, preHandler: CONF },
      async (req) =>
        ok(await setup(req).patchStation(callerOf(req), p(req).id ?? '', req.body as never)),
    );

    // ── materials + stock + restock requests ──
    app.get(
      '/fulfilment/pack-materials',
      { schema: { ...V.materialList, ...routeDocs(D.materials) }, preHandler: R },
      async (req) =>
        ok(
          await setup(req).materials({
            kind: kind(q(req).kind),
            active: q(req).active as boolean | undefined,
          }),
        ),
    );
    app.post(
      '/fulfilment/pack-materials',
      { schema: { ...V.materialCreate, ...routeDocs(D.materialCreate) }, preHandler: CONF },
      async (req, reply) =>
        sendIdempotent(req, reply, 'fulfilment.pack-material-create', 201, () =>
          setup(req).createMaterial(callerOf(req), req.body as never),
        ),
    );
    app.patch(
      '/fulfilment/pack-materials/:id',
      { schema: { ...V.materialPatch, ...routeDocs(D.materialPatch) }, preHandler: CONF },
      async (req) =>
        ok(await setup(req).patchMaterial(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.get(
      '/fulfilment/pack-materials/stock',
      { schema: { ...V.stockQuery, ...routeDocs(D.stock) }, preHandler: R },
      async (req) =>
        ok(
          await setup(req).stock(callerOf(req), {
            warehouseId: String(q(req).warehouseId),
            kind: kind(q(req).kind),
          }),
        ),
    );
    app.patch(
      '/fulfilment/pack-materials/:id/stock',
      { schema: { ...V.stockLimits, ...routeDocs(D.stockLimits) }, preHandler: CONF },
      async (req) =>
        ok(await setup(req).setLimits(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.get(
      '/fulfilment/pack-materials/requests',
      { schema: { ...V.requestList, ...routeDocs(D.requests) }, preHandler: R },
      async (req) =>
        paged(
          await setup(req).requests(callerOf(req), {
            warehouseId: str(q(req).warehouseId),
            status: str(q(req).status),
            materialId: str(q(req).materialId),
            limit: Number(q(req).limit ?? 20),
            ...(q(req).cursor === undefined ? {} : { cursor: String(q(req).cursor) }),
          }),
        ),
    );
    app.post(
      '/fulfilment/pack-materials/requests',
      { schema: { ...V.requestCreate, ...routeDocs(D.requestCreate) }, preHandler: RQ },
      async (req, reply) =>
        sendIdempotent(req, reply, 'fulfilment.pack-material-request', 201, () =>
          setup(req).createRequest(callerOf(req), req.body as never),
        ),
    );
    app.post(
      '/fulfilment/pack-materials/requests/:id/approve',
      { schema: { ...V.requestApprove, ...routeDocs(D.requestApprove) }, preHandler: S },
      async (req) =>
        ok(await setup(req).approve(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.post(
      '/fulfilment/pack-materials/requests/:id/reject',
      { schema: { ...V.requestReject, ...routeDocs(D.requestReject) }, preHandler: S },
      async (req) => ok(await setup(req).reject(callerOf(req), p(req).id ?? '', req.body as never)),
    );
    app.post(
      '/fulfilment/pack-materials/requests/:id/receive',
      { schema: { ...V.requestReceive, ...routeDocs(D.requestReceive) }, preHandler: S },
      async (req, reply) =>
        sendIdempotent(req, reply, 'fulfilment.pack-material-receive', 200, () =>
          setup(req).receive(callerOf(req), p(req).id ?? '', req.body as never),
        ),
    );
    app.post(
      '/fulfilment/pack-materials/requests/:id/cancel',
      { schema: { ...V.requestCancel, ...routeDocs(D.requestCancel) }, preHandler: RQ },
      async (req) => ok(await setup(req).cancel(callerOf(req), p(req).id ?? '', req.body as never)),
    );
  };
