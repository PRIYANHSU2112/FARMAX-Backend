import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  type Audience,
  audRead,
  callerOf,
  driverOf,
  driverRead,
  driverWrite,
  globalWrite,
} from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { driverVisitsDocs as A, visitsDocs } from './visits.docs.js';
import * as V from './visits.validation.js';

interface Stop {
  Params: { shipmentId: string };
}
const sid = (req: FastifyRequest) => (req.params as { shipmentId: string }).shipmentId;
const docs = (k: string) => {
  const d = A[k];
  if (d === undefined) throw new Error(`missing docs ${k}`);
  return routeDocs(d);
};

/** Driver app: the delivery stepper at the farm (`/driver-app/stops/:shipmentId/*`). */
export const driverVisitsRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('visitsService');
  const base = '/stops/:shipmentId';
  app.get<Stop>(
    base,
    { schema: { ...V.stopParams, ...docs('stop') }, preHandler: driverRead },
    async (req) => ok(await service().stop(driverOf(req), sid(req))),
  );
  app.get<Stop>(
    `${base}/contact`,
    { schema: { ...V.stopParams, ...docs('contact') }, preHandler: driverRead },
    async (req) => ok(await service().contact(driverOf(req), sid(req))),
  );
  app.post<Stop>(
    `${base}/start`,
    { schema: { ...V.stopParams, ...docs('start') }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'stops.start', 200, () =>
        service().start(driverOf(req), sid(req)),
      ),
  );
  app.post<Stop & { Body: { lat: number; lng: number; accuracyM?: number } }>(
    `${base}/arrive`,
    { schema: { ...V.arriveBody, ...docs('arrive') }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'stops.arrive', 200, () =>
        service().arrive(driverOf(req), sid(req), req.body),
      ),
  );
  app.post<Stop & { Body: { otp: string } }>(
    `${base}/otp/verify`,
    { schema: { ...V.otpBody, ...docs('verify') }, preHandler: driverWrite },
    async (req) => ok(await service().verifyOtp(driverOf(req), sid(req), req.body.otp)),
  );
  app.post<Stop>(
    `${base}/otp/resend`,
    { schema: { ...V.stopParams, ...docs('resend') }, preHandler: driverWrite },
    async (req) => ok(await service().resendOtp(driverOf(req), sid(req))),
  );
  app.post<Stop & { Body: { reason: string; note?: string } }>(
    `${base}/handover/request-override`,
    { schema: { ...V.overrideRequestBody, ...docs('requestOverride') }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'stops.help', 200, () =>
        service().requestOverride(driverOf(req), sid(req), req.body),
      ),
  );
  app.put<
    Stop & {
      Body: {
        packages: { packageId: string; result: 'OK' | 'BROKEN' | 'MISSING' | 'MISMATCH' }[];
        noDamageLeakShortage: boolean;
      };
    }
  >(
    `${base}/handover/seals`,
    { schema: { ...V.sealsBody, ...docs('seals') }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'stops.seals', 200, () =>
        service().seals(driverOf(req), sid(req), req.body),
      ),
  );
  app.put<{
    Params: { shipmentId: string; slot: string };
    Body: { receipt: string; sha256: string; lat?: number; lng?: number; capturedAt: string };
  }>(
    `${base}/handover/photos/:slot`,
    { schema: { ...V.photoBody, ...docs('photo') }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'stops.photo', 200, () =>
        service().photo(driverOf(req), req.params.shipmentId, req.params.slot, req.body),
      ),
  );
  app.put<
    Stop & {
      Body: {
        lines: {
          lineNo: number;
          delivered: number;
          short: number;
          damaged: number;
          refused: number;
          reason?: string | null;
        }[];
        rxConfirmedLineNos: number[];
      };
    }
  >(
    `${base}/handover/lines`,
    { schema: { ...V.linesBody, ...docs('lines') }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'stops.lines', 200, () =>
        service().lines(driverOf(req), sid(req), req.body),
      ),
  );
  app.put<
    Stop & {
      Body: {
        readings: {
          packageId: string;
          loggerSerial: string;
          currentC: number;
          minC: number | null;
          maxC: number | null;
          readAt: string;
          source: 'MANUAL' | 'BLE' | 'NFC';
        }[];
      };
    }
  >(
    `${base}/handover/temperature`,
    { schema: { ...V.temperatureBody, ...docs('temperature') }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'stops.temperature', 200, () =>
        service().temperature(driverOf(req), sid(req), req.body),
      ),
  );
  app.get<Stop>(
    `${base}/handover`,
    { schema: { ...V.stopParams, ...docs('handover') }, preHandler: driverRead },
    async (req) => ok(await service().handover(driverOf(req), sid(req))),
  );
  app.post<
    Stop & {
      Body: {
        receiverName: string;
        handoverPoint?: string;
        signatureReceipt?: string;
        capturedAt: string;
      };
    }
  >(
    `${base}/handover/confirm`,
    { schema: { ...V.confirmBody, ...docs('confirm') }, preHandler: driverWrite },
    async (req, reply) => {
      const raw = req.headers['x-device-time'];
      const r = await service().confirm(
        driverOf(req),
        sid(req),
        req.body,
        typeof raw === 'string' ? raw : undefined,
      );
      return reply.code(r.httpStatus).send(ok(r.body));
    },
  );
  app.get<Stop>(
    `${base}/receipt`,
    { schema: { ...V.stopParams, ...docs('receipt') }, preHandler: driverRead },
    async (req) => ok(await service().receipt(driverOf(req), sid(req))),
  );
  app.get('/failure-reasons', { schema: docs('reasons'), preHandler: driverRead }, async () =>
    ok(await service().failureReasons()),
  );
  app.post<Stop & { Body: { channel: string; outcome: string } }>(
    `${base}/contact-attempts`,
    { schema: { ...V.contactBody, ...docs('contactAttempt') }, preHandler: driverWrite },
    async (req) => ok(await service().contactAttempt(driverOf(req), sid(req), req.body)),
  );
  app.post<
    Stop & {
      Body: {
        reasonCode: string;
        note?: string;
        photoReceipts?: string[];
        lat?: number;
        lng?: number;
      };
    }
  >(
    `${base}/fail`,
    { schema: { ...V.failBody, ...docs('fail') }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'stops.fail', 200, () =>
        service().fail(driverOf(req), sid(req), req.body),
      ),
  );
};

/** LOG on both panels: stops needing a decision, evidence, override-deliver, live board. */
export const visitsRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = visitsDocs(aud);
    const KEY = 'logistics.exceptions_manage';
    const service = () => app.diContainer.resolve('visitsService');
    app.get<{
      Querystring: {
        warehouseId?: string;
        status?: string;
        tripId?: string;
        cursor?: string;
        limit: number;
      };
    }>(
      '/visits',
      { schema: { ...V.visitsQuery, ...routeDocs(D.list) }, preHandler: audRead(aud, KEY) },
      async (req) => paginated(await service().list(callerOf(req), req.query)),
    );
    app.get<{ Params: { id: string } }>(
      '/visits/:id',
      { schema: { ...V.visitParams, ...routeDocs(D.evidence) }, preHandler: audRead(aud, KEY) },
      async (req) => ok(await service().evidence(callerOf(req), req.params.id)),
    );
    app.post<{ Params: { shipmentId: string }; Body: { reason: string } }>(
      '/stops/:shipmentId/override-deliver',
      {
        schema: { ...V.overrideDeliverBody, ...routeDocs(D.override) },
        preHandler: globalWrite('logistics.delivery_override'),
      },
      async (req) =>
        ok(await service().overrideDeliver(callerOf(req), req.params.shipmentId, req.body.reason)),
    );
    app.get<{ Querystring: { warehouseId?: string } }>(
      '/live',
      { schema: { ...V.liveQuery, ...routeDocs(D.live) }, preHandler: audRead(aud, KEY) },
      async (req) => ok(await service().live(callerOf(req), req.query)),
    );
  };
