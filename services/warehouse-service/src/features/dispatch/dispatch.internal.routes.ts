import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import type { AppHandover } from '../fulfilment/index.js';
import Joi from 'joi';

import {
  type CompleteReason,
  DELIVERY_TABS,
  type DeliveryTab,
  type PingIn,
} from './dispatch.driver.js';
import { driverSnapshot, tripSnapshot, vehicleSnapshot } from './dispatch.events.js';

const ID = Joi.string().guid({ version: ['uuidv7', 'uuidv4'] });
const PAGE = Joi.object({
  after: ID,
  limit: Joi.number().integer().min(1).max(500).default(200),
});
const DAY_MS = 86_400_000;

interface Page {
  after?: string;
  limit: number;
}
const page = (req: FastifyRequest) => req.query as Page;
const next = (rows: readonly { id: string }[], limit: number) =>
  rows.length === limit ? (rows.at(-1)?.id ?? null) : null;

/**
 * D-67 `/internal/wms/driver/*` for logistics-service (service token checked in onRequest; never
 * routed by the gateway; not in Swagger; no routes when INTERNAL_SERVICE_TOKEN is unset).
 *   GET /sync/drivers | /sync/vehicles | /sync/trips   resync paging: the same snapshots as the
 *       dispatch.*_changed.v1 events (by id; `nextAfter` null = last page). Trips: running ones +
 *       those created in the last `sinceDays` days.
 *   GET /drivers?ids=  names, phones and home warehouse of ≤ 100 drivers (driver app + panel lists).
 * Driver app (every call names the driver; another driver's trip / shipment → 404):
 *   GET  /trips/:tripId/manifest     trip, origin node, vehicle, drops in stop order
 *   GET  /deliveries · /deliveries/:shipmentId   "My deliveries" (tab, search, keyset cursor)
 *   GET  /summary?from&to            home counters (to pick up, in transit, delivered, failed)
 *   GET  /scan?code                  shipment no. / trip no. / unit QR
 *   POST /pings                      shift GPS points → attributed to the running trip
 *   POST /trips/:tripId/complete     Back at depot / end of shift (409 OPEN_STOPS)
 *   GET  /stops/:shipmentId          stop detail (lines, batches, receiver, code state)
 *   POST /stops/:shipmentId/start | /otp/verify | /otp/resend | /deliver | /override | /fail
 *        (deliver / override idempotent on sourceRef; fail idempotent per attempt)
 *   POST /returns/scan · GET /trips/:tripId/assets   end of shift: shipper / logger returns
 *   GET /trips/:tripId/distance                      paid km from stored GPS points (statements)
 */
export const dispatchInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const guard = [internalAuth(token)];
  const repo = (req: FastifyRequest) => req.diScope.resolve('dispatchRepository');

  app.get(
    '/sync/drivers',
    { schema: { hide: true, querystring: PAGE }, onRequest: guard },
    async (req) => {
      const { after, limit } = page(req);
      const rows = await repo(req).syncDrivers(after, limit);
      return ok({ items: rows.map(driverSnapshot), nextAfter: next(rows, limit) });
    },
  );

  app.get(
    '/sync/vehicles',
    { schema: { hide: true, querystring: PAGE }, onRequest: guard },
    async (req) => {
      const { after, limit } = page(req);
      const rows = await repo(req).syncVehicles(after, limit);
      return ok({ items: rows.map(vehicleSnapshot), nextAfter: next(rows, limit) });
    },
  );

  app.get(
    '/sync/trips',
    {
      schema: {
        hide: true,
        querystring: PAGE.keys({ sinceDays: Joi.number().integer().min(1).max(90).default(30) }),
      },
      onRequest: guard,
    },
    async (req) => {
      const { after, limit, sinceDays } = req.query as Page & { sinceDays: number };
      const rows = await repo(req).syncTrips(
        after,
        limit,
        new Date(Date.now() - sinceDays * DAY_MS),
      );
      return ok({ items: rows.map((t) => tripSnapshot(t, [])), nextAfter: next(rows, limit) });
    },
  );

  app.get(
    '/drivers',
    {
      schema: {
        hide: true,
        querystring: Joi.object({
          ids: Joi.array().items(ID.required()).single().min(1).max(100).required(),
        }),
      },
      onRequest: guard,
    },
    async (req) => {
      const { ids } = req.query as { ids: string[] };
      const drivers = await repo(req).driversByIds(ids);
      const homes = await req.diScope
        .resolve('warehousesService')
        .findMany(drivers.flatMap((d) => (d.warehouseId === null ? [] : [d.warehouseId])));
      const byId = new Map(homes.map((w) => [w.id, w] as const));
      return ok(
        drivers.map((d) => {
          const w = d.warehouseId === null ? null : (byId.get(d.warehouseId) ?? null);
          return {
            driverId: d.id,
            name: d.name,
            phone: d.phone,
            licenceNo: d.licenceNo,
            warehouse:
              w === null
                ? null
                : {
                    id: w.id,
                    code: w.code,
                    name: w.name,
                    city: w.city,
                    district: w.district,
                    stateCode: w.stateCode,
                  },
          };
        }),
      );
    },
  );
  // ── D-67 driver app ──
  const driver = (req: FastifyRequest) => req.diScope.resolve('driverDispatch');
  const DRIVER = Joi.object({ driverId: ID.required() });

  app.get(
    '/trips/:tripId/manifest',
    {
      schema: {
        hide: true,
        params: Joi.object({ tripId: ID.required() }),
        querystring: DRIVER,
      },
      onRequest: guard,
    },
    async (req) => {
      const { tripId } = req.params as { tripId: string };
      return ok(await driver(req).manifest((req.query as { driverId: string }).driverId, tripId));
    },
  );

  app.get(
    '/deliveries',
    {
      schema: {
        hide: true,
        querystring: DRIVER.keys({
          tab: Joi.string().valid(...Object.keys(DELIVERY_TABS)),
          q: Joi.string().trim().min(2).max(60),
          cursor: Joi.string().max(200),
          limit: Joi.number().integer().min(1).max(100).default(20),
        }),
      },
      onRequest: guard,
    },
    async (req) => {
      const q = req.query as {
        driverId: string;
        tab?: DeliveryTab;
        q?: string;
        cursor?: string;
        limit: number;
      };
      return ok(await driver(req).deliveries(q.driverId, q));
    },
  );

  app.get(
    '/deliveries/:shipmentId',
    {
      schema: {
        hide: true,
        params: Joi.object({ shipmentId: ID.required() }),
        querystring: DRIVER,
      },
      onRequest: guard,
    },
    async (req) => {
      const { shipmentId } = req.params as { shipmentId: string };
      return ok(
        await driver(req).delivery((req.query as { driverId: string }).driverId, shipmentId),
      );
    },
  );

  app.get(
    '/summary',
    {
      schema: {
        hide: true,
        querystring: DRIVER.keys({
          from: Joi.date().iso().required(),
          to: Joi.date().iso().required(),
        }),
      },
      onRequest: guard,
    },
    async (req) => {
      const q = req.query as { driverId: string; from: Date; to: Date };
      return ok(await driver(req).summary(q.driverId, q.from, q.to));
    },
  );

  app.get(
    '/scan',
    {
      schema: {
        hide: true,
        querystring: DRIVER.keys({ code: Joi.string().trim().min(3).max(120).required() }),
      },
      onRequest: guard,
    },
    async (req) => {
      const q = req.query as { driverId: string; code: string };
      return ok(await driver(req).scan(q.driverId, q.code));
    },
  );

  app.post(
    '/pings',
    {
      schema: {
        hide: true,
        body: DRIVER.keys({
          points: Joi.array()
            .items(
              Joi.object({
                lat: Joi.number().min(-90).max(90).required(),
                lng: Joi.number().min(-180).max(180).required(),
                accuracyM: Joi.number().integer().min(0).max(100_000).allow(null),
                speedKmh: Joi.number().min(0).max(300).allow(null),
                at: Joi.date().iso().raw().required(),
              }),
            )
            .min(1)
            .max(500)
            .required(),
        }),
      },
      onRequest: guard,
    },
    async (req) => {
      const b = req.body as { driverId: string; points: PingIn[] };
      return ok(await driver(req).pings(b.driverId, b.points, req.id));
    },
  );

  app.post(
    '/trips/:tripId/complete',
    {
      schema: {
        hide: true,
        params: Joi.object({ tripId: ID.required() }),
        body: DRIVER.keys({
          reason: Joi.string().valid('BACK_AT_DEPOT', 'SHIFT_END').required(),
        }),
      },
      onRequest: guard,
    },
    async (req) => {
      const { tripId } = req.params as { tripId: string };
      const b = req.body as { driverId: string; reason: CompleteReason };
      return ok(await driver(req).complete(b.driverId, tripId, b.reason, req.id));
    },
  );
  // ── D-67 stop actions (driver app) ──
  const STOP = Joi.object({ shipmentId: ID.required() });
  const HANDOVER = {
    sourceRef: ID.required(),
    receiverName: Joi.string().trim().min(2).max(120).required(),
    receivedLines: Joi.array()
      .items(
        Joi.object({
          lineNo: Joi.number().integer().min(1).required(),
          qty: Joi.number().integer().min(0).required(),
        }),
      )
      .max(200),
    mediaKeys: Joi.array().items(Joi.string().max(300)).max(20).required(),
    signatureKey: Joi.string().max(300).allow(null),
    lat: Joi.number().min(-90).max(90).allow(null),
    lng: Joi.number().min(-180).max(180).allow(null),
    occurredAt: Joi.date().iso().raw().required(),
    tempStatus: Joi.string().valid('COMPLIANT', 'EXCURSION', 'DATA_INCOMPLETE').allow(null),
    arrivalTempC: Joi.number().min(-60).max(80).allow(null),
    handoverPoint: Joi.string().trim().max(120).allow(null),
  };
  const sid = (req: FastifyRequest) => (req.params as { shipmentId: string }).shipmentId;
  const driverOf = (req: FastifyRequest) =>
    ((req.body ?? req.query) as { driverId: string }).driverId;

  app.get(
    '/stops/:shipmentId',
    { schema: { hide: true, params: STOP, querystring: DRIVER }, onRequest: guard },
    async (req) => ok(await driver(req).stop(driverOf(req), sid(req))),
  );
  app.post(
    '/stops/:shipmentId/start',
    { schema: { hide: true, params: STOP, body: DRIVER }, onRequest: guard },
    async (req) => ok(await driver(req).startStop(driverOf(req), sid(req))),
  );
  app.post(
    '/stops/:shipmentId/otp/verify',
    {
      schema: {
        hide: true,
        params: STOP,
        body: DRIVER.keys({
          otp: Joi.string()
            .pattern(/^\d{6}$/)
            .required(),
        }),
      },
      onRequest: guard,
    },
    async (req) =>
      ok(await driver(req).verifyOtp(driverOf(req), sid(req), (req.body as { otp: string }).otp)),
  );
  app.post(
    '/stops/:shipmentId/otp/resend',
    { schema: { hide: true, params: STOP, body: DRIVER }, onRequest: guard },
    async (req) => ok(await driver(req).resendOtp(driverOf(req), sid(req))),
  );
  app.post(
    '/stops/:shipmentId/deliver',
    { schema: { hide: true, params: STOP, body: DRIVER.keys(HANDOVER) }, onRequest: guard },
    async (req) => {
      const { driverId, ...h } = req.body as AppHandover & { driverId: string };
      return ok(await driver(req).deliver(driverId, sid(req), h));
    },
  );
  app.post(
    '/stops/:shipmentId/override',
    {
      schema: {
        hide: true,
        params: STOP,
        body: DRIVER.keys({
          ...HANDOVER,
          actorUserId: ID.required(),
          reason: Joi.string().trim().min(5).max(500).required(),
        }),
      },
      onRequest: guard,
    },
    async (req) => {
      const { driverId, ...h } = req.body as AppHandover & {
        driverId: string;
        actorUserId: string;
        reason: string;
      };
      return ok(await driver(req).override(driverId, sid(req), h));
    },
  );
  app.post(
    '/stops/:shipmentId/fail',
    {
      schema: {
        hide: true,
        params: STOP,
        body: DRIVER.keys({
          attemptNo: Joi.number().integer().min(1).required(),
          reason: Joi.string().trim().min(2).max(300).required(),
          note: Joi.string().trim().max(500).allow(null),
        }),
      },
      onRequest: guard,
    },
    async (req) => {
      const { driverId, ...b } = req.body as {
        driverId: string;
        attemptNo: number;
        reason: string;
        note?: string | null;
      };
      return ok(await driver(req).fail(driverId, sid(req), b));
    },
  );

  // ── D-67 end of shift ──
  app.post(
    '/returns/scan',
    {
      schema: {
        hide: true,
        body: DRIVER.keys({ code: Joi.string().trim().min(3).max(60).required() }),
      },
      onRequest: guard,
    },
    async (req) => {
      const b = req.body as { driverId: string; code: string };
      return ok(await driver(req).returnScan(b.driverId, b.code));
    },
  );
  app.get(
    '/trips/:tripId/distance',
    {
      schema: { hide: true, params: Joi.object({ tripId: ID.required() }), querystring: DRIVER },
      onRequest: guard,
    },
    async (req) =>
      ok(
        await driver(req).distance(
          (req.query as { driverId: string }).driverId,
          (req.params as { tripId: string }).tripId,
        ),
      ),
  );
  // D-80 P8: logistics trip costing (margin report, monthly rate proposals).
  app.get(
    '/costing',
    {
      schema: {
        hide: true,
        querystring: Joi.object({
          kind: Joi.string().valid('TRIP', 'COURIER').required(),
          since: Joi.date().iso().required(),
          afterAt: Joi.date().iso(),
          afterId: ID,
          limit: Joi.number().integer().min(1).max(50).default(20),
        }).and('afterAt', 'afterId'),
      },
      onRequest: guard,
    },
    async (req) => {
      const q = req.query as {
        kind: 'TRIP' | 'COURIER';
        since: string;
        afterAt?: string;
        afterId?: string;
        limit: number;
      };
      return ok(
        await driver(req).costing({
          kind: q.kind,
          since: new Date(q.since),
          ...(q.afterAt === undefined || q.afterId === undefined
            ? {}
            : { after: { at: new Date(q.afterAt), id: q.afterId } }),
          limit: q.limit,
        }),
      );
    },
  );
  app.get(
    '/trips/:tripId/assets',
    {
      schema: { hide: true, params: Joi.object({ tripId: ID.required() }), querystring: DRIVER },
      onRequest: guard,
    },
    async (req) =>
      ok(
        await driver(req).tripAssets(
          (req.query as { driverId: string }).driverId,
          (req.params as { tripId: string }).tripId,
        ),
      ),
  );
};
