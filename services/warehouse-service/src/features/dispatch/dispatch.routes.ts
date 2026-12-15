import { Readable } from 'node:stream';

import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import {
  type Audience,
  audRead,
  audScan,
  audWrite,
  callerOf,
  rateLimit,
} from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { type Paging, pageBody } from '../../middleware/paging.js';
import { dispatchDocs } from './dispatch.docs.js';
import * as V from './dispatch.validation.js';

type Q = Record<string, string | number | boolean | undefined>;
const q = (req: FastifyRequest) => req.query as Q;
const p = (req: FastifyRequest) => req.params as Record<string, string>;
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed view of the validated body
const b = <T>(req: FastifyRequest) => req.body as T;
const svc = (req: FastifyRequest) => req.diScope.resolve('dispatchService');
const flow = (req: FastifyRequest) => req.diScope.resolve('dispatchFlow');
const courier = (req: FastifyRequest) => req.diScope.resolve('dispatchCourier');
const fleet = (req: FastifyRequest) => req.diScope.resolve('dispatchFleet');
const id = (req: FastifyRequest) => p(req).id ?? '';
const sid = (req: FastifyRequest) => p(req).shipmentId ?? '';
const paging = (req: FastifyRequest): Paging => ({
  limit: Number(q(req).limit ?? 20),
  ...(q(req).cursor === undefined ? {} : { cursor: String(q(req).cursor) }),
  ...(q(req).page === undefined ? {} : { page: Number(q(req).page) }),
});
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed filter view of the validated query
const filters = <T>(req: FastifyRequest): T => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(q(req)))
    if (v !== undefined && !['cursor', 'page', 'limit'].includes(k)) out[k] = v;
  return out as T;
};

/** D-57b Phase 4a dispatch (W3.08, W3.19 + fleet, routes, trips). Both audiences, same handlers. */
export const dispatchRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = dispatchDocs(aud);
    type Docs = Parameters<typeof routeDocs>[0];
    type H = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
    const get = (path: string, schema: object, docs: Docs, h: H) =>
      app.get(
        path,
        { schema: { ...schema, ...routeDocs(docs) }, preHandler: audRead(aud, 'fulfilment.view') },
        h,
      );
    const write = (
      method: 'post' | 'patch' | 'delete',
      path: string,
      schema: object,
      docs: Docs,
      key: string,
      h: H,
      extra: unknown[] = [],
    ) =>
      app[method](
        path,
        {
          schema: { ...schema, ...routeDocs(docs) },
          preHandler: [...audWrite(aud, key), ...(extra as never[])],
        },
        h,
      );
    const FLEET = 'logistics.fleet_manage';
    const ASSIGN = 'logistics.dispatch_assign';

    // routes, carriers, vehicles, drivers
    get('/dispatch/routes', V.routesQuery, D.routes, async (req) =>
      ok(await svc(req).routes(callerOf(req), filters(req))),
    );
    write('post', '/dispatch/routes', V.routeCreate, D.routeCreate, FLEET, async (req, reply) =>
      reply.code(201).send(ok(await svc(req).createRoute(callerOf(req), b(req)))),
    );
    write('patch', '/dispatch/routes/:id', V.routePatch, D.routePatch, FLEET, async (req) =>
      ok(await svc(req).updateRoute(callerOf(req), id(req), b(req))),
    );
    get('/dispatch/carriers', V.carriersQuery, D.carriers, async (req) =>
      ok(await svc(req).carriers(filters(req))),
    );
    write(
      'post',
      '/dispatch/carriers',
      V.carrierCreate,
      D.carrierCreate,
      FLEET,
      async (req, reply) =>
        reply.code(201).send(ok(await svc(req).createCarrier(callerOf(req), b(req)))),
    );
    write('patch', '/dispatch/carriers/:id', V.carrierPatch, D.carrierPatch, FLEET, async (req) =>
      ok(await svc(req).updateCarrier(callerOf(req), id(req), b(req))),
    );
    get('/dispatch/vehicles', V.vehiclesQuery, D.vehicles, async (req) =>
      ok(await svc(req).vehicles(callerOf(req), filters(req))),
    );
    write(
      'post',
      '/dispatch/vehicles',
      V.vehicleCreate,
      D.vehicleCreate,
      FLEET,
      async (req, reply) =>
        reply.code(201).send(ok(await svc(req).createVehicle(callerOf(req), b(req)))),
    );
    write('patch', '/dispatch/vehicles/:id', V.vehiclePatch, D.vehiclePatch, FLEET, async (req) =>
      ok(await svc(req).updateVehicle(callerOf(req), id(req), b(req))),
    );
    get('/dispatch/drivers', V.driversQuery, D.drivers, async (req) =>
      ok(await svc(req).drivers(callerOf(req), filters(req))),
    );
    write('post', '/dispatch/drivers', V.driverCreate, D.driverCreate, FLEET, async (req, reply) =>
      reply.code(201).send(ok(await svc(req).createDriver(callerOf(req), b(req)))),
    );
    write('patch', '/dispatch/drivers/:id', V.driverPatch, D.driverPatch, FLEET, async (req) =>
      ok(await svc(req).updateDriver(callerOf(req), id(req), b(req))),
    );
    write(
      'post',
      '/dispatch/drivers/:id/app-access',
      V.idParams,
      D.driverAppAccess,
      FLEET,
      async (req) => ok(await svc(req).grantAppAccess(callerOf(req), id(req))),
    );

    // trips
    write('post', '/dispatch/trips', V.tripCreate, D.tripCreate, ASSIGN, async (req, reply) =>
      reply.code(201).send(ok(await svc(req).createTrip(callerOf(req), b(req)))),
    );
    write(
      'post',
      '/dispatch/transfer-trips',
      V.transferTripCreate,
      D.transferTripCreate,
      ASSIGN,
      async (req, reply) =>
        reply.code(201).send(ok(await svc(req).createTransferTrip(callerOf(req), b(req)))),
    );
    get('/dispatch/trips', V.tripsQuery, D.trips, async (req) =>
      pageBody(await svc(req).trips(callerOf(req), filters(req), paging(req))),
    );
    get('/dispatch/weighbridge/recent', V.weighRecentQuery, D.weighRecent, async (req) =>
      ok(
        await svc(req).recentWeighings(
          callerOf(req),
          q(req).warehouseId as string | undefined,
          Number(q(req).limit),
        ),
      ),
    );
    get('/dispatch/trips/:id', V.idParams, D.trip, async (req) =>
      ok(await svc(req).trip(callerOf(req), id(req))),
    );
    write(
      'post',
      '/dispatch/trips/:id/shipments',
      V.tripShipments,
      D.tripShipments,
      ASSIGN,
      async (req) =>
        ok(
          await svc(req).addShipments(
            callerOf(req),
            id(req),
            b<{ shipmentIds: string[] }>(req).shipmentIds,
          ),
        ),
    );
    write(
      'delete',
      '/dispatch/trips/:id/shipments/:shipmentId',
      V.tripShipmentParams,
      D.tripShipmentRemove,
      ASSIGN,
      async (req) => ok(await svc(req).removeShipment(callerOf(req), id(req), sid(req))),
    );
    write('post', '/dispatch/trips/:id/loading', V.loadingSchema, D.loading, ASSIGN, async (req) =>
      ok(await svc(req).loading(callerOf(req), id(req), b(req))),
    );
    write('post', '/dispatch/trips/:id/weighbridge', V.weighSchema, D.weigh, ASSIGN, async (req) =>
      ok(await svc(req).weighbridge(callerOf(req), id(req), b(req))),
    );
    get('/dispatch/trips/:id/weighbridge', V.idParams, D.weighView, async (req) =>
      ok(await svc(req).weighbridgeView(callerOf(req), id(req))),
    );
    write('post', '/dispatch/trips/:id/depart', V.departSchema, D.depart, ASSIGN, async (req) =>
      ok(await svc(req).depart(callerOf(req), id(req), b(req))),
    );
    write(
      'post',
      '/dispatch/trips/:id/complete',
      V.completeSchema,
      D.complete,
      ASSIGN,
      async (req) => ok(await svc(req).complete(callerOf(req), id(req), b(req))),
    );
    write('post', '/dispatch/trips/:id/cancel', V.cancelSchema, D.cancel, ASSIGN, async (req) =>
      ok(await svc(req).cancel(callerOf(req), id(req), b<{ reason: string }>(req).reason)),
    );
    write(
      'post',
      '/dispatch/trips/:id/asset-returns/confirm',
      V.cancelSchema,
      D.assetReturns,
      'logistics.assets_manage',
      async (req) =>
        ok(
          await svc(req).confirmAssetReturns(
            callerOf(req),
            id(req),
            b<{ reason: string }>(req).reason,
          ),
        ),
    );
    write(
      'post',
      '/dispatch/trips/:id/reassign',
      V.reassignSchema,
      D.reassign,
      ASSIGN,
      async (req) => ok(await svc(req).reassign(callerOf(req), id(req), b(req))),
    );
    write(
      'post',
      '/dispatch/trips/:id/pings',
      V.pingSchema,
      D.ping,
      'logistics.consignment_view',
      async (req) => ok(await svc(req).ping(callerOf(req), id(req), b(req))),
      [rateLimit('ping', 60, 60)],
    );
    get('/dispatch/trips/:id/route', V.idParams, D.route, async (req) =>
      ok(await svc(req).route(callerOf(req), id(req))),
    );
    get('/dispatch/trips/:id/tracking', V.idParams, D.tracking, async (req) =>
      ok(await svc(req).tracking(callerOf(req), id(req))),
    );

    // D-75 W11 dispatch wizard
    get('/dispatch/board', V.boardQuery, D.board, async (req) =>
      pageBody(
        await flow(req).board(
          callerOf(req),
          filters<{ tab: 'ready' | 'assigned' | 'in_transit' | 'completed' }>(req),
          paging(req),
        ),
      ),
    );
    get('/dispatch/board/kpis', V.boardKpisQuery, D.boardKpis, async (req) => {
      const { warehouseId, ...rest } = filters<{ warehouseId?: string; channel?: string; priority?: string; zone?: string }>(req);
      return ok(await flow(req).kpis(callerOf(req), warehouseId, rest));
    });
    get('/dispatch/activity', V.activityQuery, D.activity, async (req) =>
      ok(
        await flow(req).activity(
          callerOf(req),
          q(req).warehouseId as string | undefined,
          Number(q(req).limit),
        ),
      ),
    );
    get('/dispatch/shipments/:id/readiness', V.idParams, D.readiness, async (req) =>
      ok(await flow(req).readiness(callerOf(req), id(req))),
    );
    app.post(
      '/dispatch/trips/fit-check',
      {
        schema: { ...V.fitCheckSchema, ...routeDocs(D.fitCheck) },
        preHandler: audRead(aud, 'fulfilment.view'),
      },
      async (req) => ok(await flow(req).fitCheck(callerOf(req), b(req))),
    );
    get('/dispatch/trips/:id/checklist', V.idParams, D.checklist, async (req) =>
      ok(await flow(req).checklist(callerOf(req), id(req))),
    );
    write(
      'post',
      '/dispatch/trips/:id/checklist/confirm',
      V.checklistConfirmSchema,
      D.checklistConfirm,
      ASSIGN,
      async (req) => ok(await flow(req).confirmChecklist(callerOf(req), id(req), b(req))),
    );
    get('/dispatch/trips/:id/scan-out', V.idParams, D.scanOut, async (req) =>
      ok(await flow(req).scanOut(callerOf(req), id(req))),
    );
    app.post(
      '/dispatch/trips/:id/scan-out',
      { schema: { ...V.scanOutSchema, ...routeDocs(D.scan) }, preHandler: audScan(aud, ASSIGN) },
      async (req) =>
        ok(await flow(req).scan(callerOf(req), id(req), b<{ code: string }>(req).code)),
    );
    write(
      'post',
      '/dispatch/trips/:id/acknowledge',
      V.acknowledgeSchema,
      D.acknowledge,
      ASSIGN,
      async (req) => ok(await flow(req).acknowledge(callerOf(req), id(req), b(req))),
    );
    write(
      'post',
      '/dispatch/trips/:id/gate-entry',
      V.gateEntrySchema,
      D.gateEntry,
      ASSIGN,
      async (req) =>
        ok(
          await flow(req).linkGateEntry(
            callerOf(req),
            id(req),
            b<{ gateEntryId: string }>(req).gateEntryId,
          ),
        ),
    );

    // D-75 W11.11 courier
    get('/dispatch/courier-consignments', V.couriersQuery, D.couriers, async (req) =>
      pageBody(await courier(req).list(callerOf(req), filters(req), paging(req))),
    );
    get('/dispatch/courier-consignments/:id', V.idParams, D.courier, async (req) =>
      ok(await courier(req).get(callerOf(req), id(req))),
    );
    write(
      'post',
      '/dispatch/courier-consignments',
      V.courierCreate,
      D.courierCreate,
      ASSIGN,
      async (req, reply) =>
        sendIdempotent(req, reply, 'dispatch.courier-create', 201, () =>
          courier(req).create(callerOf(req), b(req)),
        ),
    );
    write(
      'post',
      '/dispatch/courier-consignments/:id/handover',
      V.courierHandover,
      D.courierHandover,
      ASSIGN,
      async (req) =>
        ok(await courier(req).handover(callerOf(req), id(req), b<{ codes: string[] }>(req).codes)),
    );
    write(
      'post',
      '/dispatch/courier-consignments/:id/cancel',
      V.cancelSchema,
      D.courierCancel,
      ASSIGN,
      async (req) =>
        ok(await courier(req).cancel(callerOf(req), id(req), b<{ reason: string }>(req).reason)),
    );

    // D-75 W18 fleet
    get('/dispatch/fleet/summary', V.warehouseQuery, D.fleetSummary, async (req) =>
      ok(await fleet(req).summary(callerOf(req), q(req).warehouseId as string | undefined)),
    );
    get('/dispatch/fleet/board', V.fleetBoardQuery, D.fleetBoard, async (req) =>
      pageBody(await fleet(req).board(callerOf(req), filters(req), paging(req))),
    );
    get('/dispatch/fleet/running-cost', V.runningCostQuery, D.runningCost, async (req) =>
      ok(await fleet(req).runningCost(callerOf(req), filters(req))),
    );
    get('/dispatch/trips/:id/load-plan', V.idParams, D.loadPlan, async (req) =>
      ok(await fleet(req).loadPlan(callerOf(req), id(req))),
    );
    write(
      'post',
      '/dispatch/trips/:id/load-plan/confirm',
      V.loadPlanConfirmSchema,
      D.loadPlanConfirm,
      ASSIGN,
      async (req) => ok(await fleet(req).confirmLoadPlan(callerOf(req), id(req), b(req))),
    );
    write(
      'patch',
      '/dispatch/trips/:id/route',
      V.routeUpdateSchema,
      D.routeUpdate,
      ASSIGN,
      async (req) => {
        await fleet(req).updateRoute(callerOf(req), id(req), b(req));
        return ok(await svc(req).route(callerOf(req), id(req)));
      },
    );
    get('/dispatch/trips/:id/closure', V.idParams, D.closure, async (req) =>
      ok(await fleet(req).closure(callerOf(req), id(req))),
    );
    get('/dispatch/trips/:id/costs', V.idParams, D.costs, async (req) =>
      ok(await fleet(req).costs(callerOf(req), id(req))),
    );
    write(
      'post',
      '/dispatch/trips/:id/costs',
      V.costsAddSchema,
      D.costsAdd,
      FLEET,
      async (req, reply) =>
        sendIdempotent(req, reply, 'dispatch.trip-costs', 201, () =>
          fleet(req).addCosts(callerOf(req), id(req), b(req)),
        ),
    );
    write(
      'post',
      '/dispatch/trips/:id/costs/:costId/void',
      V.costVoidSchema,
      D.costVoid,
      FLEET,
      async (req) =>
        ok(
          await fleet(req).voidCost(
            callerOf(req),
            id(req),
            p(req).costId ?? '',
            b<{ reason: string }>(req).reason,
          ),
        ),
    );
    get('/dispatch/maintenance', V.maintenanceQuery, D.maintenance, async (req) =>
      pageBody(await fleet(req).services(callerOf(req), filters(req), paging(req))),
    );
    get('/dispatch/vehicles/:id/maintenance', V.idParams, D.vehicleMaintenance, async (req) =>
      ok(await fleet(req).vehicleMaintenance(callerOf(req), id(req))),
    );
    write(
      'post',
      '/dispatch/vehicles/:id/maintenance',
      V.serviceCreateSchema,
      D.serviceCreate,
      FLEET,
      async (req, reply) =>
        sendIdempotent(req, reply, 'dispatch.vehicle-service', 201, () =>
          fleet(req).scheduleService(callerOf(req), id(req), b(req)),
        ),
    );
    write(
      'post',
      '/dispatch/maintenance/:id/start',
      V.serviceStartSchema,
      D.serviceStart,
      FLEET,
      async (req) => ok(await fleet(req).startService(callerOf(req), id(req), b(req))),
    );
    write(
      'post',
      '/dispatch/maintenance/:id/complete',
      V.serviceCompleteSchema,
      D.serviceComplete,
      FLEET,
      async (req) => ok(await fleet(req).completeService(callerOf(req), id(req), b(req))),
    );
    write(
      'post',
      '/dispatch/maintenance/:id/cancel',
      V.serviceCancelSchema,
      D.serviceCancel,
      FLEET,
      async (req) => ok(await fleet(req).cancelService(callerOf(req), id(req), b(req))),
    );

    // W3.08 dispatched
    get('/fulfilment/dispatched', V.dispatchedQuery, D.dispatched, async (req) =>
      pageBody(await svc(req).dispatched(callerOf(req), filters(req), paging(req))),
    );
    get(
      '/fulfilment/shipments/:shipmentId/dispatch-summary',
      V.shipmentParams,
      D.summary,
      async (req) => ok(await svc(req).shipmentSummary(callerOf(req), sid(req))),
    );
    get('/fulfilment/shipments/:shipmentId/vehicle', V.shipmentParams, D.vehicle, async (req) =>
      ok(await svc(req).shipmentVehicle(callerOf(req), sid(req))),
    );
    get(
      '/fulfilment/shipments/:shipmentId/tracking',
      V.shipmentParams,
      D.shipTracking,
      async (req) => ok(await svc(req).shipmentTracking(callerOf(req), sid(req))),
    );
    get('/fulfilment/shipments/:shipmentId/dispatch-info', V.shipmentParams, D.info, async (req) =>
      ok(await svc(req).shipmentDispatchInfo(callerOf(req), sid(req))),
    );

    // W3.19 bulk
    get('/bulk/kpis', V.bulkKpisQuery, D.bulkKpis, async (req) =>
      ok(await svc(req).bulkKpis(callerOf(req), q(req).warehouseId as string | undefined)),
    );
    get('/bulk/orders', V.bulkOrdersQuery, D.bulkOrders, async (req) =>
      pageBody(await svc(req).bulkOrders(callerOf(req), filters(req), paging(req))),
    );
    get('/bulk/bays', V.whRequired, D.bays, async (req) =>
      ok(await svc(req).bays(callerOf(req), String(q(req).warehouseId))),
    );
    get('/bulk/corridors', V.whRequired, D.corridors, async (req) =>
      ok(await svc(req).corridors(callerOf(req), String(q(req).warehouseId))),
    );
    app.get(
      '/bulk/orders/export.csv',
      {
        schema: { ...V.bulkOrdersQuery, ...routeDocs(D.bulkCsv) },
        preHandler: [...audRead(aud, 'fulfilment.view'), rateLimit('export', 5, 60)],
      },
      async (req, reply) =>
        reply
          .header('content-type', 'text/csv; charset=utf-8')
          .header(
            'content-disposition',
            `attachment; filename="bulk-manifest-${new Date().toISOString().slice(0, 10)}.csv"`,
          )
          .send(Readable.from(svc(req).bulkCsv(callerOf(req), filters(req)))),
    );
  };
