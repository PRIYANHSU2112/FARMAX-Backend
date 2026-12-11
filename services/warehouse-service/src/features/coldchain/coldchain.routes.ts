import { Readable } from 'node:stream';

import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf, rateLimit } from '../../middleware/guards.js';
import { type Paging, pageBody } from '../../middleware/paging.js';
import { coldchainDocs, ingestDocs } from './coldchain.docs.js';
import type { ReadingIn } from './coldchain.service.js';
import * as V from './coldchain.validation.js';

type Q = Record<string, string | number | undefined>;
const q = (req: FastifyRequest) => req.query as Q;
const prm = (req: FastifyRequest) => req.params as Record<string, string>;
const id = (req: FastifyRequest) => prm(req).id ?? '';
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed view of the validated body
const b = <T>(req: FastifyRequest) => req.body as T;
const paging = (x: Q): Paging => ({
  limit: Number(x.limit ?? 20),
  ...(x.cursor === undefined ? {} : { cursor: String(x.cursor) }),
});
const pick = (x: Q, ...keys: string[]) =>
  Object.fromEntries(keys.flatMap((k) => (x[k] === undefined ? [] : [[k, String(x[k])]]))) as Record<string, string>;
const range = (x: Q) => ({ ...pick(x, 'zoneId', 'deviceId'), warehouseId: String(x.warehouseId), from: String(x.from), to: String(x.to) });
const svc = (req: FastifyRequest) => req.diScope.resolve('coldchainService');
const exc = (req: FastifyRequest) => req.diScope.resolve('coldExcursions');
const pol = (req: FastifyRequest) => req.diScope.resolve('coldPolicies');
const csv = (reply: FastifyReply, fileName: string, body: string | Readable) =>
  reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${fileName}"`).send(body);

/**
 * D-77 W10 cold chain on both audiences (`/wms/coldchain/*`, admin = GLOBAL). Activation checks
 * its GLOBAL key and maker ≠ checker in the service.
 */
export const coldchainRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = coldchainDocs(aud);
    const R = audRead(aud, 'cold_chain.view');
    const M = audWrite(aud, 'cold_chain.manage');
    const QA = audWrite(aud, 'quality.deviation_close');
    const EXPORT = [...R, rateLimit('export', 5, 60)];

    // ── W10.01 / W10.02 / W10.06 ──
    app.get('/coldchain/dashboard', { schema: { ...V.warehouseQuery, ...routeDocs(D.dashboard) }, preHandler: R }, async (req) =>
      ok(await svc(req).dashboard(callerOf(req), String(q(req).warehouseId))),
    );
    app.get('/coldchain/rooms/:zoneId', { schema: { ...V.roomQuery, ...routeDocs(D.room) }, preHandler: R }, async (req) =>
      ok(await svc(req).room(callerOf(req), String(q(req).warehouseId), prm(req).zoneId ?? '', String(q(req).window) as '6h' | '24h' | '7d')),
    );
    app.get('/coldchain/readings', { schema: { ...V.readingsQuery, ...routeDocs(D.readings) }, preHandler: R }, async (req) =>
      pageBody(await svc(req).readings(callerOf(req), range(q(req)), paging(q(req)))),
    );
    app.get('/coldchain/reports', { schema: { ...V.reportQuery, ...routeDocs(D.report) }, preHandler: R }, async (req) =>
      ok(await svc(req).report(callerOf(req), range(q(req)))),
    );
    app.get('/coldchain/reports/export.csv', { schema: { ...V.reportQuery, ...routeDocs(D.exportCsv) }, preHandler: EXPORT }, async (req, reply) =>
      csv(reply, `cold-readings-${new Date().toISOString().slice(0, 10)}.csv`, Readable.from(svc(req).exportCsv(callerOf(req), range(q(req))))),
    );

    // ── W10.05 excursions ──
    app.get('/coldchain/excursions', { schema: { ...V.excursionsQuery, ...routeDocs(D.excursions) }, preHandler: R }, async (req) =>
      pageBody(await exc(req).list(callerOf(req), pick(q(req), 'warehouseId', 'status', 'zoneId', 'deviceId'), paging(q(req)))),
    );
    app.get('/coldchain/excursions/:id', { schema: { ...V.idParam, ...routeDocs(D.excursion) }, preHandler: R }, async (req) =>
      ok(await exc(req).get(callerOf(req), id(req))),
    );
    app.get('/coldchain/excursions/:id/report.csv', { schema: { ...V.idParam, ...routeDocs(D.excursionCsv) }, preHandler: EXPORT }, async (req, reply) => {
      const f = await exc(req).reportCsv(callerOf(req), id(req));
      return csv(reply, f.fileName, f.body);
    });
    app.post('/coldchain/excursions', { schema: { ...V.excursionRaise, ...routeDocs(D.excursionRaise) }, preHandler: M }, async (req, reply) =>
      reply.code(201).send(ok(await exc(req).raiseManual(callerOf(req), b(req)))),
    );
    app.post('/coldchain/excursions/:id/acknowledge', { schema: { ...V.excursionAck, ...routeDocs(D.excursionAck) }, preHandler: M }, async (req) =>
      ok(await exc(req).acknowledge(callerOf(req), id(req), b(req))),
    );
    app.post('/coldchain/excursions/:id/investigate', { schema: { ...V.excursionInvestigate, ...routeDocs(D.excursionInvestigate) }, preHandler: M }, async (req) =>
      ok(await exc(req).investigate(callerOf(req), id(req), b(req))),
    );
    app.post('/coldchain/excursions/:id/dismiss', { schema: { ...V.excursionDismiss, ...routeDocs(D.excursionDismiss) }, preHandler: M }, async (req) =>
      ok(await exc(req).dismiss(callerOf(req), id(req), b(req))),
    );
    app.post('/coldchain/excursions/:id/close', { schema: { ...V.excursionClose, ...routeDocs(D.excursionClose) }, preHandler: M }, async (req) =>
      ok(await exc(req).close(callerOf(req), id(req), b(req))),
    );

    // ── W10.08 devices, keys, manual readings ──
    app.get('/coldchain/devices', { schema: { ...V.devicesQuery, ...routeDocs(D.devices) }, preHandler: R }, async (req) =>
      pageBody(await svc(req).devices(callerOf(req), pick(q(req), 'warehouseId', 'zoneId', 'kind', 'status'), paging(q(req)))),
    );
    app.get('/coldchain/devices/:id', { schema: { ...V.idParam, ...routeDocs(D.device) }, preHandler: R }, async (req) =>
      ok(await svc(req).device(callerOf(req), id(req))),
    );
    app.post('/coldchain/devices', { schema: { ...V.deviceCreate, ...routeDocs(D.deviceCreate) }, preHandler: M }, async (req, reply) =>
      reply.code(201).send(ok(await svc(req).createDevice(callerOf(req), b(req)))),
    );
    app.patch('/coldchain/devices/:id', { schema: { ...V.deviceUpdate, ...routeDocs(D.deviceUpdate) }, preHandler: M }, async (req) =>
      ok(await svc(req).updateDevice(callerOf(req), id(req), b(req))),
    );
    app.post('/coldchain/devices/:id/retire', { schema: { ...V.deviceRetire, ...routeDocs(D.deviceRetire) }, preHandler: M }, async (req) =>
      ok(await svc(req).retireDevice(callerOf(req), id(req), b(req))),
    );
    app.post('/coldchain/devices/:id/keys', { schema: { ...V.idParam, ...routeDocs(D.keyCreate) }, preHandler: M }, async (req, reply) =>
      reply.code(201).header('cache-control', 'no-store').send(ok(await svc(req).createKey(callerOf(req), id(req)))),
    );
    app.post('/coldchain/keys/:kid/revoke', { schema: { ...V.keyRevoke, ...routeDocs(D.keyRevoke) }, preHandler: M }, async (req) =>
      ok(await svc(req).revokeKey(callerOf(req), prm(req).kid ?? '', b(req))),
    );
    app.post('/coldchain/devices/:id/readings', { schema: { ...V.manualReading, ...routeDocs(D.manualReading) }, preHandler: M }, async (req, reply) =>
      reply.code(201).send(ok(await svc(req).manualReading(callerOf(req), id(req), b(req)))),
    );

    // ── W10.09 alarm policies ──
    app.get('/coldchain/alarm-policies', { schema: { ...V.policiesQuery, ...routeDocs(D.alarmPolicies) }, preHandler: R }, async (req) =>
      pageBody(await pol(req).alarmPolicies(pick(q(req), 'scopeKey', 'status'), paging(q(req)))),
    );
    app.get('/coldchain/alarm-policies/:id', { schema: { ...V.idParam, ...routeDocs(D.alarmPolicy) }, preHandler: R }, async (req) =>
      ok(await pol(req).alarmPolicy(id(req))),
    );
    app.post('/coldchain/alarm-policies', { schema: { ...V.alarmCreate, ...routeDocs(D.alarmCreate) }, preHandler: M }, async (req, reply) =>
      reply.code(201).send(ok(await pol(req).createAlarm(callerOf(req), b(req)))),
    );
    app.patch('/coldchain/alarm-policies/:id', { schema: { ...V.alarmUpdate, ...routeDocs(D.alarmUpdate) }, preHandler: M }, async (req) =>
      ok(await pol(req).updateAlarm(callerOf(req), id(req), b(req))),
    );
    app.post('/coldchain/alarm-policies/:id/activate', { schema: { ...V.policyActivate, ...routeDocs(D.alarmActivate) }, preHandler: M }, async (req) =>
      ok(await pol(req).activateAlarm(callerOf(req), id(req), b(req))),
    );
    app.post('/coldchain/alarm-policies/:id/retire', { schema: { ...V.policyRetire, ...routeDocs(D.alarmRetire) }, preHandler: M }, async (req) =>
      ok(await pol(req).retireAlarm(callerOf(req), id(req), b(req))),
    );

    // ── W10.12 stability policies + exposure ──
    app.get('/coldchain/stability-policies', { schema: { ...V.policiesQuery, ...routeDocs(D.stabilityPolicies) }, preHandler: R }, async (req) =>
      pageBody(await pol(req).stabilityPolicies(pick(q(req), 'scopeKey', 'status'), paging(q(req)))),
    );
    app.get('/coldchain/stability-policies/:id', { schema: { ...V.idParam, ...routeDocs(D.stabilityPolicy) }, preHandler: R }, async (req) =>
      ok(await pol(req).stabilityPolicy(id(req))),
    );
    app.post('/coldchain/stability-policies', { schema: { ...V.stabilityCreate, ...routeDocs(D.stabilityCreate) }, preHandler: QA }, async (req, reply) =>
      reply.code(201).send(ok(await pol(req).createStability(callerOf(req), b(req)))),
    );
    app.patch('/coldchain/stability-policies/:id', { schema: { ...V.stabilityUpdate, ...routeDocs(D.stabilityUpdate) }, preHandler: QA }, async (req) =>
      ok(await pol(req).updateStability(callerOf(req), id(req), b(req))),
    );
    app.post('/coldchain/stability-policies/:id/activate', { schema: { ...V.policyActivate, ...routeDocs(D.stabilityActivate) }, preHandler: QA }, async (req) =>
      ok(await pol(req).activateStability(callerOf(req), id(req), b(req))),
    );
    app.post('/coldchain/stability-policies/:id/retire', { schema: { ...V.policyRetire, ...routeDocs(D.stabilityRetire) }, preHandler: QA }, async (req) =>
      ok(await pol(req).retireStability(callerOf(req), id(req), b(req))),
    );
    app.get('/coldchain/batches/:batchId/exposure', { schema: { ...V.batchParam, ...routeDocs(D.exposure) }, preHandler: R }, async (req) =>
      ok(await exc(req).batchExposure(callerOf(req), prm(req).batchId ?? '')),
    );

    // ── W10.10 qualifications, calibrations, calendar ──
    app.get('/coldchain/qualifications', { schema: { ...V.qualificationsQuery, ...routeDocs(D.qualifications) }, preHandler: R }, async (req) =>
      pageBody(await pol(req).qualifications(callerOf(req), pick(q(req), 'warehouseId', 'zoneId'), paging(q(req)))),
    );
    app.post('/coldchain/qualifications', { schema: { ...V.qualificationCreate, ...routeDocs(D.qualificationCreate) }, preHandler: M }, async (req, reply) =>
      reply.code(201).send(ok(await pol(req).createQualification(callerOf(req), b(req)))),
    );
    app.get('/coldchain/calibrations', { schema: { ...V.calibrationsQuery, ...routeDocs(D.calibrations) }, preHandler: R }, async (req) =>
      pageBody(
        await pol(req).calibrations(callerOf(req), { ...pick(q(req), 'deviceId'), warehouseId: String(q(req).warehouseId) }, paging(q(req))),
      ),
    );
    app.post('/coldchain/calibrations', { schema: { ...V.calibrationCreate, ...routeDocs(D.calibrationCreate) }, preHandler: M }, async (req, reply) =>
      reply.code(201).send(ok(await pol(req).createCalibration(callerOf(req), b(req)))),
    );
    app.get('/coldchain/calibrations/register.csv', { schema: { ...V.warehouseQuery, ...routeDocs(D.registerCsv) }, preHandler: EXPORT }, async (req, reply) => {
      const f = await pol(req).registerCsv(callerOf(req), String(q(req).warehouseId));
      return csv(reply, f.fileName, f.body);
    });
    app.get('/coldchain/calendar', { schema: { ...V.calendarQuery, ...routeDocs(D.calendar) }, preHandler: R }, async (req) =>
      ok(await pol(req).calendar(callerOf(req), { ...pick(q(req), 'warehouseId'), from: String(q(req).from), to: String(q(req).to) })),
    );

    // ── W10.03 packing, W10.11 assets ──
    app.get('/coldchain/packing/:shipmentId/spec', { schema: { ...V.shipmentParam, ...routeDocs(D.packingSpec) }, preHandler: R }, async (req) =>
      ok(await pol(req).packingSpec(callerOf(req), prm(req).shipmentId ?? '')),
    );
    app.get('/coldchain/assets/kpis', { schema: { ...V.warehouseQuery, ...routeDocs(D.assetKpis) }, preHandler: R }, async (req) =>
      ok(await pol(req).assetKpis(callerOf(req), String(q(req).warehouseId))),
    );
    app.post('/coldchain/assets/condition', { schema: { ...V.coolantCondition, ...routeDocs(D.coolantCondition) }, preHandler: M }, async (req) =>
      ok(await pol(req).conditionCoolant(callerOf(req), b(req))),
    );
  };

/**
 * IoT gateways (`/iot/coldchain/readings`, gateway route `/v1/iot/coldchain`): no JWT, the device
 * key is the credential; never under `/wms`, so no staff guard can be bypassed by path.
 */
export const iotColdchainRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    '/readings',
    {
      schema: { ...V.ingestBody, ...routeDocs(ingestDocs) },
      bodyLimit: 262_144,
      preHandler: [rateLimit('cold-ingest', 240, 60)],
      logLevel: 'warn',
    },
    async (req) => {
      const raw = req.headers['x-device-key'];
      return ok(await svc(req).ingest(typeof raw === 'string' ? raw : undefined, b<{ readings: ReadingIn[] }>(req).readings));
    },
  );
};
