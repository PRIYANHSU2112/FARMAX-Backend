import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';

export const COLDCHAIN_AREA = 'Cold chain';
export const IOT_TAG = 'IoT · Cold-chain gateways';

const any = Joi.object().unknown(true);
const VERSIONED = `${IF_VERSION} 409 INVALID_STATE outside the allowed statuses.`;
const device = Joi.object({
  id: Joi.string(),
  warehouseId: Joi.string(),
  zoneId: Joi.string().allow(null),
  kind: Joi.string().valid('SENSOR', 'GATEWAY'),
  code: Joi.string().example('CR1-S01'),
  name: Joi.string().example('Cold room 1 · probe A'),
  gatewayId: Joi.string().allow(null),
  model: Joi.string().allow(null),
  serialNo: Joi.string().allow(null),
  intervalSeconds: Joi.number().integer().example(300),
  calibratedUntil: Joi.string().allow(null),
  status: Joi.string().valid('ACTIVE', 'RETIRED'),
  lastReadingAt: Joi.string().allow(null),
  lastTempC: Joi.number().allow(null).example(4.2),
  online: Joi.boolean(),
  offlineSince: Joi.string().allow(null),
  version: Joi.number().integer(),
}).meta({ className: 'ColdDevice' });
const excursion = Joi.object({
  id: Joi.string(),
  excNo: Joi.string().example('EXC-2612-0004'),
  warehouseId: Joi.string(),
  zoneId: Joi.string().allow(null),
  deviceId: Joi.string(),
  kind: Joi.string().valid('HIGH', 'LOW', 'SPIKE', 'MANUAL'),
  level: Joi.number().integer().min(0).max(3),
  levelLabel: Joi.string().example('Critical'),
  status: Joi.string().valid('OPEN', 'RECOVERED', 'UNDER_INVESTIGATION', 'CLOSED', 'DISMISSED'),
  statusLabel: Joi.string(),
  startedAt: Joi.string(),
  endedAt: Joi.string().allow(null),
  peakC: Joi.number().example(11.4),
  lastC: Joi.number(),
  holdIds: Joi.array().items(Joi.string()),
  investigationId: Joi.string().allow(null),
  version: Joi.number().integer(),
}).meta({ className: 'ColdExcursion' });
const policy = Joi.object({
  id: Joi.string(),
  name: Joi.string(),
  scopeKey: Joi.string().example('ALL'),
  minC: Joi.number().example(2),
  maxC: Joi.number().example(8),
  status: Joi.string().valid('DRAFT', 'ACTIVE', 'SUPERSEDED', 'RETIRED'),
  createdBy: Joi.string(),
  activatedBy: Joi.string().allow(null),
  activatedAt: Joi.string().allow(null),
  version: Joi.number().integer(),
})
  .unknown(true)
  .meta({ className: 'ColdPolicy' });

/** D-77 W10 cold chain on both audiences. */
export const coldchainDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) => wmsDoc(aud, COLDCHAIN_AREA, s, p, o);
  const exc = (s: string, description: string) => d(s, 'cold_chain.manage', { data: excursion, errors: [404, 409, 422], description });
  const pol = (s: string, p: string, description: string, status?: 201) =>
    d(s, p, { data: policy, errors: [404, 409, 422], description, ...(status === undefined ? {} : { status }) });
  return {
    dashboard: d('W10.01 Cold-chain dashboard', 'cold_chain.view', {
      data: any,
      description: 'Rooms with live temperature and state (OK / EXCURSION / OFFLINE), open excursions by level, active temperature holds, cold orders queue, sensor health. D-78: each room also has `humidityPct` (mean of the sensors\' newest reading in the last 24 h; null without one), `capacity{units}` (sum of bin capacities) and `occupancy{units,pct}`.',
    }),
    room: d('W10.02 Cold room detail', 'cold_chain.view', {
      data: any,
      description: 'Limits in force, series (raw readings for 6h; hourly min / max / average for 24h and 7d), bays with stock, sensors, open excursion. D-78: `humidityPct`, `capacity{units}`, `occupancy{units,pct}`; 6h series points carry `humidityPct`.',
    }),
    readings: d('W10.02 Raw readings', 'cold_chain.view', {
      paginated: true,
      data: Joi.array().items(any),
      description: 'Keyset on time, newest first. `from` / `to` required, at most 92 days.',
    }),
    report: d('W10.06 Cold-chain report', 'cold_chain.view', {
      data: any,
      description: 'Per sensor: readings, sync % (received vs expected at its interval), min / max with time, average, MKT (from hourly rollups), excursions. At most 92 days.',
    }),
    exportCsv: d('W10.06 Readings export (CSV)', 'cold_chain.view', {
      data: Joi.string(),
      description: 'Streamed CSV of raw readings (at most 500,000 rows, 92 days). 5 exports / minute.',
    }),
    excursions: d('W10.05 Excursions', 'cold_chain.view', {
      paginated: true,
      data: Joi.array().items(excursion),
      description: 'status ACTIVE = open, recovered or under investigation. Newest first.',
    }),
    excursion: d('W10.05 Excursion detail', 'cold_chain.view', {
      data: any,
      errors: [404],
      description: 'Levels reached with times, evidence (hourly series of the window), MKT, holds placed, investigation, audit trail.',
    }),
    excursionCsv: d('W10.05 Excursion report (CSV)', 'cold_chain.view', { data: Joi.string(), errors: [404] }),
    excursionRaise: d('W10.02 Raise an excursion by hand', 'cold_chain.manage', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
      description: 'Staff saw the room out of range (logger down): opens a MANUAL excursion on the sensor (one open per sensor: 409 EXCURSION_OPEN), escalated like a measured one.',
    }),
    excursionAck: exc('Acknowledge an excursion', `Records who saw it (escalation continues while OPEN). ${VERSIONED}`),
    excursionInvestigate: exc('W10.07 Investigate an excursion', `RECOVERED → UNDER_INVESTIGATION with a QI- investigation (W14.07) that also covers its holds. ${VERSIONED}`),
    excursionDismiss: exc('Dismiss (sensor fault)', `OPEN / RECOVERED → DISMISSED with a reason; refused once stock was held (409 HOLDS_EXIST). ${VERSIONED}`),
    excursionClose: exc('Close an excursion', `RECOVERED (no holds) or UNDER_INVESTIGATION with the investigation decided → CLOSED. ${VERSIONED}`),
    devices: d('W10.08 Sensors and gateways', 'cold_chain.view', { paginated: true, data: Joi.array().items(device) }),
    device: d('W10.08 Device detail', 'cold_chain.view', { data: any, errors: [404], description: 'Gateways include their keys (kid, created, last used, revoked; never the secret).' }),
    deviceCreate: d('W10.08 Register a device', 'cold_chain.manage', {
      status: 201,
      data: device,
      errors: [404, 409, 422],
      description: 'Code unique per warehouse (409 CODE_TAKEN). Sensors name their room (zone) and gateway.',
    }),
    deviceUpdate: d('W10.08 Update a device', 'cold_chain.manage', { data: device, errors: [404, 409, 422], description: VERSIONED }),
    deviceRetire: d('W10.08 Retire a device', 'cold_chain.manage', {
      data: device,
      errors: [404, 409, 422],
      description: `Refused while the sensor has an open excursion (409 EXCURSION_OPEN). A gateway's keys are revoked. ${VERSIONED}`,
    }),
    keyCreate: d('W10.08 Issue a gateway key', 'cold_chain.manage', {
      status: 201,
      data: Joi.object({ gatewayId: Joi.string(), kid: Joi.string(), key: Joi.string(), header: Joi.string().example('X-Device-Key'), shownOnce: Joi.boolean() }),
      errors: [404, 409],
      description: 'Returns `kid.secret` ONCE; only its SHA-256 is stored. Several keys may be live (rotation): revoke the old one after the gateway switched.',
    }),
    keyRevoke: d('W10.08 Revoke a gateway key', 'cold_chain.manage', { data: any, errors: [404, 409, 422], description: '409 ALREADY_REVOKED.' }),
    manualReading: d('W10.08 Record a reading by hand', 'cold_chain.manage', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
      description: 'Logger failure fallback (§22.1): reason required; evaluated for excursions like a gateway reading. 409 DUPLICATE_READING.',
    }),
    alarmPolicies: d('W10.09 Alarm policies', 'cold_chain.view', { paginated: true, data: Joi.array().items(policy) }),
    alarmPolicy: d('W10.09 Alarm policy', 'cold_chain.view', { data: policy, errors: [404] }),
    alarmCreate: pol('W10.09 Draft an alarm policy', 'cold_chain.manage', 'scope = a cold room (warehouseId + zoneId) or the network default (no zone: GLOBAL key). Limits: hardMin ≤ min < max ≤ hardMax; warning ≤ critical ≤ hold minutes.', 201),
    alarmUpdate: pol('W10.09 Edit a draft alarm policy', 'cold_chain.manage', `DRAFT only, by its maker or a GLOBAL key holder. ${VERSIONED}`),
    alarmActivate: pol('W10.09 Activate an alarm policy', 'cold_chain.manage (GLOBAL)', `DRAFT → ACTIVE by someone other than the maker (403 SOD_VIOLATION); the scope's previous ACTIVE → SUPERSEDED. Applies to readings from now. 409 ACTIVATED_CONCURRENTLY. ${VERSIONED}`),
    alarmRetire: pol('W10.09 Retire an alarm policy', 'cold_chain.manage', `DRAFT (maker) or ACTIVE (GLOBAL) → RETIRED; a retired room policy falls back to ALL / the room's own range. ${VERSIONED}`),
    stabilityPolicies: d('W10.12 Stability policies', 'cold_chain.view', { paginated: true, data: Joi.array().items(policy) }),
    stabilityPolicy: d('W10.12 Stability policy', 'cold_chain.view', { data: policy, errors: [404] }),
    stabilityCreate: pol('W10.12 Draft a stability policy', 'quality.deviation_close (GLOBAL)', 'scopeKey = a variant id or a temperature class. Cumulative excursion minutes, MKT ceiling, cold packing needs (logger, coolant, longest transit).', 201),
    stabilityUpdate: pol('W10.12 Edit a draft stability policy', 'quality.deviation_close (GLOBAL)', VERSIONED),
    stabilityActivate: pol('W10.12 Activate a stability policy', 'quality.deviation_close (GLOBAL)', `QA checker ≠ maker (403 SOD_VIOLATION); previous ACTIVE of the scope → SUPERSEDED. ${VERSIONED}`),
    stabilityRetire: pol('W10.12 Retire a stability policy', 'quality.deviation_close (GLOBAL)', VERSIONED),
    exposure: d('W10.12 Batch exposure', 'cold_chain.view', {
      data: any,
      errors: [404],
      description: 'Cumulative minutes out of range and MKT across room excursions vs the stability policy (variant, else temperature class): WITHIN / EXCEEDED / NO_POLICY.',
    }),
    qualifications: d('W10.10 Room qualifications', 'cold_chain.view', { paginated: true, data: Joi.array().items(any) }),
    qualificationCreate: d('W10.10 Record a qualification', 'cold_chain.manage', {
      status: 201,
      data: any,
      errors: [404, 422],
      description: 'IQ / OQ / PQ / temperature mapping of a room with its report file.',
    }),
    calibrations: d('W10.10 Sensor calibrations', 'cold_chain.view', { paginated: true, data: Joi.array().items(any) }),
    calibrationCreate: d('W10.10 Record a sensor calibration', 'cold_chain.manage', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
      description: "Certificate (append-only); the sensor's calibratedUntil becomes the latest valid-until. Loggers are calibrated under assets.",
    }),
    calendar: d('W10.10 Qualification and calibration calendar', 'cold_chain.view', {
      data: Joi.array().items(any),
      description: 'Room qualifications, sensor and logger calibrations ending in [from, to] (≤ 366 days): OVERDUE / DUE.',
    }),
    registerCsv: d('W10.10 Calibration register (CSV)', 'cold_chain.view', { data: Joi.string() }),
    packingSpec: d('W10.03 Cold packing spec', 'cold_chain.view', {
      data: any,
      errors: [404],
      description: 'Box range from the lines’ temperature classes, stability policy needs (logger, coolant, longest transit) and each box’s shipper / logger / seal / coolant vs the need. Validate the pack with the package verify (D-75).',
    }),
    assetKpis: d('W10.11 Shipper, coolant and logger inventory KPIs', 'cold_chain.view', {
      data: any,
      description: 'Kind × status counts, loggers out of / due for calibration (30 days), coolant packs conditioned in the last 24 h.',
    }),
    coolantCondition: d('W10.11 Mark coolant packs conditioned', 'cold_chain.manage', {
      data: any,
      errors: [404, 409, 422],
      description: 'AVAILABLE coolant packs of the warehouse, by tag (≤ 200): conditioned now, valid 24 h. 409 COOLANT_REFUSED lists the tags refused.',
    }),
  };
};

export const ingestDocs: RouteDocs = {
  tag: IOT_TAG,
  summary: 'Post gateway readings',
  description:
    'Gateway batch of up to 500 readings (body ≤ 256 KB) for sensors registered under THIS gateway. Header `X-Device-Key: <kid>.<secret>` (issued in W10.08). A reading already stored (same sensor and time) is skipped, so retries are safe. Times more than 5 minutes ahead or older than 30 days are rejected per reading. 401 for a missing, unknown or revoked key. 240 requests / minute per IP.',
  auth: 'Device key in `X-Device-Key` (no JWT).',
  success: {
    status: 200,
    description: 'Accepted / duplicate / rejected counts',
    data: Joi.object({
      accepted: Joi.number().integer(),
      duplicates: Joi.number().integer(),
      rejected: Joi.array().items(Joi.object({ index: Joi.number().integer(), reason: Joi.string().valid('UNKNOWN_SENSOR', 'TIME_OUT_OF_RANGE') })),
    }),
  },
  errors: [401, 422] as never,
};
