import Joi from 'joi';

import { ID } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';

const VERSION = Joi.number().integer().min(0).required();
const NOTE = Joi.string().trim().max(500).allow(null, '');
const REASON = Joi.string().trim().min(5).max(300).required();
const EVIDENCE = Joi.array().items(Joi.string().trim().max(300)).max(6);
const list = (extra: Record<string, Joi.Schema>) => ({
  querystring: Joi.object({
    warehouseId: ID,
    cursor: PAGING.cursor,
    limit: Joi.number().integer().min(1).max(50).default(20),
    ...extra,
  }),
});

export const SHORT_REASONS = [
  'NOT_FOUND',
  'DAMAGED',
  'EXPIRED',
  'WRONG_ITEM',
  'QTY_MISMATCH',
  'OTHER',
] as const;
export const WAVE_METHODS = ['DISCRETE', 'ZONE', 'CLUSTER', 'CART', 'PUT_WALL'] as const;
export const WAVE_GROUPS = ['ROUTE', 'PRIORITY', 'CUTOFF', 'ZONE', 'MANUAL'] as const;

export const idParams = { params: Joi.object({ id: ID.required() }) };
export const taskParams = { params: Joi.object({ taskId: ID.required() }) };
export const whQuery = {
  querystring: Joi.object({ warehouseId: ID, fresh: Joi.boolean().default(false) }),
};

const YMD = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
/** D-78 C36 */
export const pnpQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    fresh: Joi.boolean().default(false),
    from: YMD,
    to: YMD,
  }),
};

export const pickScan = {
  ...idParams,
  body: Joi.object({
    allocationId: ID.required(),
    binCode: Joi.string()
      .trim()
      .min(1)
      .max(120)
      .required()
      .description('Bin code, or a pallet label in the bin'),
    code: Joi.string()
      .trim()
      .min(1)
      .max(120)
      .required()
      .description('Unit QR, carton / case label, GS1 / GTIN / vendor barcode'),
    qty: Joi.number()
      .integer()
      .min(1)
      .max(10_000)
      .description('Barcode scans only (default 1); labels carry their own count'),
  }),
};

export const reportShort = {
  ...idParams,
  body: Joi.object({
    allocationId: ID.required(),
    shortQty: Joi.number().integer().min(1).max(100_000).required(),
    reasonCode: Joi.string()
      .valid(...SHORT_REASONS)
      .required(),
    note: NOTE,
    evidenceKeys: EVIDENCE,
  }),
};

export const shortList = list({
  status: Joi.string()
    .valid('OPEN', 'REALLOCATED', 'ESCALATED', 'CANCELLED', 'all')
    .default('OPEN'),
  shipmentId: ID,
});
export const reallocate = {
  ...idParams,
  body: Joi.object({
    positionId: ID.description(
      'A named lot; omit for the next FEFO lot. Not FEFO → `fulfilment.fefo_override` + reason',
    ),
    reason: Joi.string().trim().min(5).max(300),
    expectedVersion: VERSION,
  }).with('positionId', 'reason'),
};
export const escalate = {
  ...idParams,
  body: Joi.object({ note: REASON, expectedVersion: VERSION }),
};
export const cancelShort = {
  ...idParams,
  body: Joi.object({ note: NOTE, expectedVersion: VERSION }),
};

export const scansQuery = list({ stage: Joi.string().valid('PICK', 'PACK', 'LOAD') });

export const eligibleQuery = {
  querystring: Joi.object({
    warehouseId: ID.required(),
    routeId: ID,
    priority: Joi.string().valid('STANDARD', 'PRIORITY'),
    dueBefore: Joi.date().iso(),
    cold: Joi.boolean(),
    limit: Joi.number().integer().min(1).max(200).default(100),
  }),
};
export const waveList = list({
  status: Joi.string().valid('OPEN', 'RELEASED', 'CLOSED', 'CANCELLED', 'all').default('all'),
});
export const waveCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    name: Joi.string().trim().max(80).allow(null, ''),
    method: Joi.string()
      .valid(...WAVE_METHODS)
      .required(),
    groupBy: Joi.string()
      .valid(...WAVE_GROUPS)
      .allow(null),
    zoneId: ID.allow(null),
    routeId: ID.allow(null),
    cutoffAt: Joi.date().iso().allow(null),
    assigneeUserId: ID.allow(null),
    shipmentIds: Joi.array().items(ID).min(1).max(100).unique().required(),
  }),
};
export const waveRelease = {
  ...idParams,
  body: Joi.object({ assigneeUserId: ID.allow(null), expectedVersion: VERSION }),
};
export const waveClose = {
  ...idParams,
  body: Joi.object({ reason: REASON, expectedVersion: VERSION }),
};
export const wavePathQuery = { ...idParams, querystring: Joi.object({ zoneId: ID }) };
export const waveZone = {
  params: Joi.object({ id: ID.required(), zoneId: ID.required() }),
  body: Joi.object({ operatorUserId: ID.allow(null).required() }),
};
export const waveSlots = {
  ...idParams,
  body: Joi.object({
    containerId: ID.required(),
    slots: Joi.array()
      .items(
        Joi.object({
          shipmentId: ID.required(),
          slotNo: Joi.number().integer().min(1).max(200).required(),
        }),
      )
      .min(1)
      .max(100)
      .unique('slotNo')
      .unique('shipmentId')
      .required(),
  }),
};
export const waveConsolidate = { ...idParams, body: Joi.object({ containerId: ID }).default({}) };

export const containerList = {
  querystring: Joi.object({
    warehouseId: ID,
    type: Joi.string().valid('CART', 'PUT_WALL'),
    active: Joi.boolean(),
  }),
};
export const containerCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    code: Joi.string()
      .trim()
      .uppercase()
      .pattern(/^[A-Z0-9-]{2,20}$/)
      .required(),
    type: Joi.string().valid('CART', 'PUT_WALL').required(),
    slotCount: Joi.number().integer().min(1).max(200).required(),
    note: Joi.string().trim().max(200).allow(null, ''),
  }),
};
export const containerPatch = {
  ...idParams,
  body: Joi.object({
    slotCount: Joi.number().integer().min(1).max(200),
    active: Joi.boolean(),
    note: Joi.string().trim().max(200).allow(null, ''),
    expectedVersion: VERSION,
  }).or('slotCount', 'active', 'note'),
};
export const slotEmpty = {
  params: Joi.object({
    id: ID.required(),
    slotNo: Joi.number().integer().min(1).max(200).required(),
  }),
  body: Joi.object({ note: NOTE }).default({}),
};
