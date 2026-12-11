import Joi from 'joi';

import { ID, REASON, VERSION } from '../../middleware/http.js';

const LIMIT = Joi.number().integer().min(1).max(100).default(20);
const CURSOR = Joi.string().max(400);
const PAGE = { limit: LIMIT, cursor: CURSOR };
const TEMP = Joi.number().min(-90).max(90);
const MIN = Joi.number().integer().min(1).max(10_080);
const DATE = Joi.string().isoDate();
const DAY = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).message('must be YYYY-MM-DD');
const CODE = Joi.string().trim().uppercase().pattern(/^[A-Z0-9_-]{2,40}$/);
const NAME = Joi.string().trim().min(2).max(80);
const NOTE = Joi.string().trim().max(500).allow(null);
const MEDIA = Joi.string().trim().max(300).allow(null);
const POLICY_STATUS = Joi.string().valid('DRAFT', 'ACTIVE', 'SUPERSEDED', 'RETIRED');
const RANGE = { from: DATE.required(), to: DATE.required() };

export const idParam = { params: Joi.object({ id: ID.required() }) };
const withVersion = (extra: Record<string, Joi.Schema> = {}) => ({ ...idParam, body: Joi.object({ expectedVersion: VERSION.required(), ...extra }) });
const withReason = withVersion({ reason: REASON.required() });

// ── dashboard, rooms, readings, reports ──
export const warehouseQuery = { querystring: Joi.object({ warehouseId: ID.required() }) };
export const roomQuery = {
  params: Joi.object({ zoneId: ID.required() }),
  querystring: Joi.object({ warehouseId: ID.required(), window: Joi.string().valid('6h', '24h', '7d').default('24h') }),
};
export const readingsQuery = {
  querystring: Joi.object({ warehouseId: ID.required(), zoneId: ID, deviceId: ID, ...RANGE, ...PAGE }),
};
export const reportQuery = { querystring: Joi.object({ warehouseId: ID.required(), zoneId: ID, deviceId: ID, ...RANGE }) };

// ── IoT ingest (gateway key) ──
export const ingestBody = {
  body: Joi.object({
    readings: Joi.array()
      .items(
        Joi.object({
          sensor: CODE.required().description('Sensor code registered under this gateway'),
          at: DATE.required(),
          tempC: TEMP.required(),
          humidity: Joi.number().min(0).max(100).allow(null),
        }),
      )
      .min(1)
      .max(500)
      .required(),
  }),
};

// ── devices + keys ──
export const devicesQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    zoneId: ID,
    kind: Joi.string().valid('SENSOR', 'GATEWAY'),
    status: Joi.string().valid('ACTIVE', 'RETIRED'),
    ...PAGE,
  }),
};
export const deviceCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    kind: Joi.string().valid('SENSOR', 'GATEWAY').required(),
    code: CODE.required(),
    name: NAME.required(),
    zoneId: ID.allow(null).description('Sensors: the cold room it measures'),
    gatewayId: ID.allow(null).description('Sensors: the gateway that reports it'),
    model: Joi.string().trim().max(60).allow(null),
    serialNo: Joi.string().trim().max(60).allow(null),
    intervalSeconds: Joi.number().integer().min(30).max(3600).default(300),
  }),
};
export const deviceUpdate = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    name: NAME,
    zoneId: ID.allow(null),
    gatewayId: ID.allow(null),
    model: Joi.string().trim().max(60).allow(null),
    serialNo: Joi.string().trim().max(60).allow(null),
    intervalSeconds: Joi.number().integer().min(30).max(3600),
  }).min(2),
};
export const deviceRetire = withReason;
export const keyRevoke = {
  params: Joi.object({ kid: Joi.string().pattern(/^gk_[0-9a-f]{16}$/).required() }),
  body: Joi.object({ reason: REASON.required() }),
};
export const manualReading = {
  ...idParam,
  body: Joi.object({ at: DATE.required(), tempC: TEMP.required(), humidity: Joi.number().min(0).max(100).allow(null), reason: REASON.required() }),
};

// ── excursions ──
export const excursionsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    zoneId: ID,
    deviceId: ID,
    status: Joi.string().valid('ACTIVE', 'OPEN', 'RECOVERED', 'UNDER_INVESTIGATION', 'CLOSED', 'DISMISSED'),
    ...PAGE,
  }),
};
export const excursionRaise = { body: Joi.object({ deviceId: ID.required(), tempC: TEMP.allow(null), reason: REASON.required() }) };
export const excursionAck = withVersion({ note: NOTE });
export const excursionInvestigate = withVersion();
export const excursionDismiss = withReason;
export const excursionClose = withReason;

// ── alarm + stability policies ──
export const policiesQuery = { querystring: Joi.object({ scopeKey: Joi.string().max(36), status: POLICY_STATUS, ...PAGE }) };
const alarmFields = {
  name: NAME,
  minC: TEMP,
  maxC: TEMP,
  hardMinC: TEMP,
  hardMaxC: TEMP,
  warnAfterMin: MIN,
  criticalAfterMin: MIN,
  holdAfterMin: MIN,
  spikeDeltaC: Joi.number().min(0.1).max(50).allow(null),
  spikeWithinSec: Joi.number().integer().min(30).max(3600).allow(null),
  offlineAfterMin: Joi.number().integer().min(5).max(1440),
  remarks: NOTE,
};
export const alarmCreate = {
  body: Joi.object({
    ...alarmFields,
    warehouseId: ID.allow(null),
    zoneId: ID.allow(null).description('null = network default (ALL, GLOBAL key)'),
  }).fork(['name', 'minC', 'maxC', 'hardMinC', 'hardMaxC', 'warnAfterMin', 'criticalAfterMin', 'holdAfterMin'], (s) => s.required()),
};
export const alarmUpdate = { ...idParam, body: Joi.object({ expectedVersion: VERSION.required(), ...alarmFields }).min(2) };
export const policyActivate = withVersion({ reference: Joi.string().trim().max(80).allow(null), remarks: NOTE });
export const policyRetire = withReason;

const stabilityFields = {
  name: NAME,
  scopeKey: Joi.string().trim().max(36).description('A variant id or a temperature class (AMBIENT, AMB_CTL, CC_REF, CC_FRZ)'),
  minC: TEMP,
  maxC: TEMP,
  maxExcursionMinutes: Joi.number().integer().min(0).max(525_600),
  maxMktC: TEMP.allow(null),
  requiresLogger: Joi.boolean(),
  coolant: Joi.string().trim().max(40).allow(null),
  maxTransitHours: Joi.number().integer().min(1).max(720).allow(null),
};
export const stabilityCreate = {
  body: Joi.object(stabilityFields).fork(['name', 'scopeKey', 'minC', 'maxC', 'maxExcursionMinutes'], (s) => s.required()),
};
export const stabilityUpdate = { ...idParam, body: Joi.object({ expectedVersion: VERSION.required(), ...stabilityFields }).min(2) };

// ── qualifications, calibrations, calendar ──
export const qualificationsQuery = { querystring: Joi.object({ warehouseId: ID, zoneId: ID, ...PAGE }) };
export const qualificationCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    zoneId: ID.required(),
    kind: Joi.string().valid('IQ', 'OQ', 'PQ', 'MAPPING').required(),
    performedAt: DAY.required(),
    validUntil: DAY.required(),
    result: Joi.string().valid('PASS', 'FAIL').required(),
    receipt: MEDIA.description('Report file (media upload key, purpose wms_document)'),
    notes: NOTE,
  }),
};
export const calibrationsQuery = { querystring: Joi.object({ warehouseId: ID.required(), deviceId: ID, ...PAGE }) };
export const calibrationCreate = {
  body: Joi.object({
    deviceId: ID.required(),
    calibratedAt: DAY.required(),
    validUntil: DAY.required(),
    certificateNo: Joi.string().trim().max(60).allow(null),
    receipt: MEDIA.description('Certificate file (media upload key, purpose wms_document)'),
  }),
};
export const calendarQuery = { querystring: Joi.object({ warehouseId: ID, from: DAY.required(), to: DAY.required() }) };

// ── packing, assets, exposure ──
export const shipmentParam = { params: Joi.object({ shipmentId: ID.required() }) };
export const batchParam = { params: Joi.object({ batchId: ID.required() }) };
export const coolantCondition = {
  body: Joi.object({
    warehouseId: ID.required(),
    tags: Joi.array().items(Joi.string().trim().uppercase().max(40).required()).min(1).max(200).unique().required(),
  }),
};
