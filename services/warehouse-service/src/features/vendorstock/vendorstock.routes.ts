import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf, vendorCallerOf, vendorRead, vendorUser, vendorWrite } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { pageBody } from '../../middleware/paging.js';
import type { IncidentInput } from './vendorstock.damage.js';
import { vendorDamageDocs, vendorStockDocs as D } from './vendorstock.docs.js';
import type { Tier } from './vendorstock.rules.js';
import * as V from './vendorstock.validation.js';

type Q = Record<string, string | number | undefined>;
const q = (req: FastifyRequest) => req.query as Q;
const p = (req: FastifyRequest) => req.params as { id: string; nodeId: string; zoneId: string; binId: string };
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed view of the validated body
const b = <T>(req: FastifyRequest) => req.body as T;
const paging = (req: FastifyRequest) => ({
  limit: Number(q(req).limit ?? 20),
  ...(q(req).cursor === undefined ? {} : { cursor: String(q(req).cursor) }),
});
const str = <T extends string = string>(req: FastifyRequest, k: string): Record<string, T> =>
  q(req)[k] === undefined ? {} : { [k]: String(q(req)[k]) as T };
const vid = (req: FastifyRequest) => vendorCallerOf(req).vendorId;
const stock = (req: FastifyRequest) => req.diScope.resolve('vendorStockService');
const consignments = (req: FastifyRequest) => req.diScope.resolve('vendorConsignments');
const damage = (req: FastifyRequest) => req.diScope.resolve('vendorDamage');

const VIEW = 'vendor_portal.view';
const MANAGE = 'vendor_portal.manage';

/** D-79 P7 vendor portal (`/vendor/*` via the gateway): own consignments, inventory, expiry, damage. */
export const vendorStockRoutes: FastifyPluginAsync = async (app) => {
  const r = vendorRead(VIEW);

  app.get('/inventory/nodes', { schema: routeDocs(D.nodes), preHandler: vendorUser }, async (req) => ok(await stock(req).nodes()));

  // #69–72 consignments
  app.get('/consignments/summary', { schema: routeDocs(D.consignmentSummary), preHandler: r }, async (req) => ok(await consignments(req).summary(vid(req))));
  app.get('/consignments', { schema: { ...V.consignmentsQuery, ...routeDocs(D.consignments) }, preHandler: r }, async (req) =>
    pageBody(
      await consignments(req).list(
        vid(req),
        { ...str<'open' | 'closed'>(req, 'status'), ...str<'settled' | 'soldNotSettled' | 'unsoldInDate' | 'flagged'>(req, 'state'), ...str(req, 'q'), ...str(req, 'from'), ...str(req, 'to') },
        paging(req),
      ),
    ),
  );
  app.get('/consignments/:id', { schema: { ...V.idParams, ...routeDocs(D.consignment) }, preHandler: r }, async (req) =>
    ok(await consignments(req).detail(vid(req), p(req).id)),
  );
  app.get('/consignments/:id/receipt', { schema: { ...V.idParams, ...routeDocs(D.receipt) }, preHandler: r }, async (req) =>
    ok(await consignments(req).receipt(vid(req), p(req).id)),
  );

  // #73–78 inventory
  app.get('/inventory/summary', { schema: routeDocs(D.inventorySummary), preHandler: r }, async (req) => ok(await stock(req).inventorySummary(vid(req))));
  app.get('/inventory', { schema: { ...V.inventoryQuery, ...routeDocs(D.inventory) }, preHandler: r }, async (req) =>
    pageBody(await stock(req).inventory(vid(req), { ...str(req, 'node'), ...str(req, 'status'), ...str(req, 'q') }, paging(req))),
  );
  app.get('/inventory/nodes/:nodeId/zones/:zoneId/bin-map', { schema: { ...V.binMapParams, ...routeDocs(D.binMap) }, preHandler: r }, async (req) =>
    ok(await stock(req).binMap(vid(req), p(req).nodeId, p(req).zoneId)),
  );
  app.get('/inventory/bins/:binId', { schema: { ...V.binParams, ...routeDocs(D.bin) }, preHandler: r }, async (req) => ok(await stock(req).bin(vid(req), p(req).binId)));
  app.post('/inventory/discrepancies', { schema: { ...V.discrepancySchema, ...routeDocs(D.discrepancy) }, preHandler: vendorWrite(MANAGE) }, async (req, reply) =>
    sendIdempotent(req, reply, 'vendor.discrepancy', 201, () =>
      stock(req).reportDiscrepancy(vendorCallerOf(req), b<{ item: string; batch: string; bin?: string; expectedUnits: number; seenUnits: number; note?: string }>(req)),
    ),
  );
  app.get('/inventory/export', { schema: { ...V.exportQuery, ...routeDocs(D.export) }, preHandler: r }, async (req, reply) => {
    const f = await stock(req).export(vid(req), { format: (q(req).format ?? 'xlsx') as 'xlsx' | 'pdf', ...str(req, 'node') });
    return reply.header('content-type', f.mime).header('content-disposition', `attachment; filename="${f.name}"`).header('cache-control', 'no-store').send(f.file);
  });

  // #87–90 expiry
  app.get('/expiry/summary', { schema: routeDocs(D.expirySummary), preHandler: r }, async (req) => ok(await stock(req).expirySummary(vid(req))));
  app.get('/expiry/batches', { schema: { ...V.expiryQuery, ...routeDocs(D.expiryBatches) }, preHandler: r }, async (req) =>
    pageBody(await stock(req).expiryBatches(vid(req), { ...str<Tier>(req, 'tier'), ...str(req, 'node'), ...str(req, 'q') }, paging(req))),
  );
  app.get('/expiry/six-month-unsold', { schema: { ...V.pageQuery, ...routeDocs(D.unsold) }, preHandler: r }, async (req) =>
    pageBody(await stock(req).unsold(vid(req), paging(req))),
  );
  app.get('/expiry/expired', { schema: { ...V.pageQuery, ...routeDocs(D.expired) }, preHandler: r }, async (req) => pageBody(await stock(req).expired(vid(req), paging(req))));

  // #98–100 damage incidents
  app.get('/damage-incidents', { schema: { ...V.incidentsQuery, ...routeDocs(D.incidents) }, preHandler: r }, async (req) =>
    pageBody(await damage(req).vendorList(vid(req), { ...str(req, 'status'), ...str(req, 'from'), ...str(req, 'to') }, paging(req))),
  );
  app.get('/damage-incidents/:id', { schema: { ...V.idParams, ...routeDocs(D.incident) }, preHandler: r }, async (req) => ok(await damage(req).vendorGet(vid(req), p(req).id)));
  app.post('/damage-incidents/:id/election', { schema: { ...V.electionSchema, ...routeDocs(D.elect) }, preHandler: vendorWrite(MANAGE) }, async (req, reply) =>
    sendIdempotent(req, reply, 'vendor.damage-election', 200, () =>
      damage(req).elect(vendorCallerOf(req), p(req).id, b<{ election: 'RETURN' | 'DESTROY'; note?: string | null }>(req)),
    ),
  );
};

/** Staff side: damage incidents (#268 queue, #269 execute) and SOR storage charges (#245). */
export const vendorDamageRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const S = vendorDamageDocs(aud);
    const read = audRead(aud, 'inventory.view');
    const filters = (req: FastifyRequest) => ({ ...str(req, 'warehouseId'), ...str(req, 'vendorId') });

    app.get('/stock/damage-incidents', { schema: { ...V.staffIncidentsQuery, ...routeDocs(S.list) }, preHandler: read }, async (req) =>
      pageBody(await damage(req).list(callerOf(req), { ...filters(req), ...str(req, 'status'), ...str(req, 'from'), ...str(req, 'to') }, paging(req))),
    );
    app.post('/stock/damage-incidents', { schema: { ...V.incidentCreateSchema, ...routeDocs(S.create) }, preHandler: audWrite(aud, 'inventory.exception_raise') }, async (req, reply) =>
      sendIdempotent(req, reply, 'wms.damage-incident', 201, () => damage(req).create(callerOf(req), b<IncidentInput>(req))),
    );
    app.get('/stock/damage-incidents/:id', { schema: { ...V.idParams, ...routeDocs(S.get) }, preHandler: read }, async (req) => ok(await damage(req).get(callerOf(req), p(req).id)));
    app.post('/stock/damage-incidents/:id/cancel', { schema: { ...V.cancelSchema, ...routeDocs(S.cancel) }, preHandler: audWrite(aud, 'inventory.exception_raise') }, async (req) =>
      ok(await damage(req).cancel(callerOf(req), p(req).id, b<{ reason: string; expectedVersion: number }>(req))),
    );
    app.get('/dispositions', { schema: { ...V.dispositionsQuery, ...routeDocs(S.dispositions) }, preHandler: read }, async (req) =>
      pageBody(await damage(req).dispositions(callerOf(req), filters(req), paging(req))),
    );
    app.post('/dispositions/:id/execute', { schema: { ...V.executeSchema, ...routeDocs(S.execute) }, preHandler: audWrite(aud, 'inventory.write_off') }, async (req) =>
      ok(await damage(req).execute(callerOf(req), p(req).id, b<{ dispositionId: string; expectedVersion: number }>(req))),
    );
    app.get('/nodes/:nodeId/storage-charges', { schema: { ...V.nodeParams, ...routeDocs(S.storageCharges) }, preHandler: read }, async (req) =>
      ok(await damage(req).storageCharges(callerOf(req), p(req).nodeId)),
    );
  };

/**
 * D-79 P8 `/internal/wms/vendor-stock/*` (service token; not routed by the gateway; not in Swagger):
 * vendor-service liquidation reads the vendor's batches (tiers, off-take) and day-180 lots; P10 home
 * reads the consignment position and search reads own batches / consignments.
 */
export const vendorStockInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const opts = { onRequest: [internalAuth(token)], logLevel: 'warn' as const };
  app.get<{ Params: { vendorId: string }; Querystring: { districts?: string } }>('/:vendorId/batches', { ...opts, schema: V.internalBatchesSchema }, async (req) =>
    ok(await stock(req).liquidationBatches(req.params.vendorId, req.query.districts?.split(',').map((d) => d.trim()).filter((d) => d !== ''))),
  );
  // D-79 P10 vendor home (#36): open consignments position (donut parts).
  app.get<{ Params: { vendorId: string } }>('/:vendorId/position', { ...opts, schema: V.internalVendorSchema }, async (req) => {
    const s = await consignments(req).summary(req.params.vendorId);
    return ok({ position: s.position, openCount: s.openCount, capped: s.capped });
  });
  // D-79 P10 vendor search (#15): own batches (number prefix) and consignments (GRN / PO number), ≤ 5 each.
  app.get<{ Params: { vendorId: string }; Querystring: { q: string } }>('/:vendorId/search', { ...opts, schema: V.internalSearchSchema }, async (req) =>
    ok(await stock(req).search(req.params.vendorId, req.query.q)),
  );
  app.get<{ Params: { vendorId: string }; Querystring: { dueWithinDays: number } }>('/:vendorId/sor-lots', { ...opts, schema: V.internalLotsSchema }, async (req) =>
    ok(await stock(req).day180Lots(req.params.vendorId, req.query.dueWithinDays)),
  );
};
