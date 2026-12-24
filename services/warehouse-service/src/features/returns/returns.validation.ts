import Joi from 'joi';

import { ID, REASON, VERSION } from '../../middleware/http.js';
import { ACTIONS, BEARERS, GRADES } from './returns.rules.js';

const STATUSES = ['EXPECTED', 'PICKUP_SCHEDULED', 'PICKED_UP', 'RECEIVED', 'INSPECTED', 'CLOSED', 'CANCELLED'];
const DAY = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).message('use YYYY-MM-DD');
const NOTE = Joi.string().trim().min(5).max(500);
const EVIDENCE = Joi.array().items(Joi.string().trim().max(300)).max(12);
const BORNE_BY = Joi.string().valid(...BEARERS);
const LOSS_STATUSES = ['OPEN', 'SUBMITTED', 'CONFIRMED', 'FOUND', 'CANCELLED'];

export const idParam = { params: Joi.object({ id: ID.required() }) };

export const listQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string()
      .pattern(new RegExp(`^(${STATUSES.join('|')})(,(${STATUSES.join('|')}))*$`))
      .message('one or more statuses, comma separated'),
    type: Joi.string().valid('CUSTOMER_RETURN', 'RTO', 'FOUND'),
    q: Joi.string().trim().max(30),
    from: DAY,
    to: DAY,
    reason: Joi.string().trim().min(2).max(60).description('D-78: the failed-delivery reason of RTOs (contains)'),
    limit: Joi.number().integer().min(1).max(100).default(20),
    cursor: Joi.string().max(400),
  }),
};

/** D-78 N18 / N19 */
export const rangeQuery = { querystring: Joi.object({ warehouseId: ID, from: DAY, to: DAY }) };

export const pickupSchedule = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    pickupDate: DAY.required(),
    driverId: ID.allow(null),
    vehicleId: ID.allow(null),
  }),
};
export const versioned = { ...idParam, body: Joi.object({ expectedVersion: VERSION.required() }) };
export const withReason = {
  ...idParam,
  body: Joi.object({ expectedVersion: VERSION.required(), reason: REASON.required() }),
};

export const receive = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    lines: Joi.array()
      .items(
        Joi.object({
          orderLineNo: Joi.number().integer().min(1).required(),
          batchId: ID.required(),
          qty: Joi.number().integer().min(1).max(100_000).required(),
          condition: Joi.string().valid('INTACT', 'PACKAGING_DAMAGED', 'DAMAGED', 'OPENED').required(),
          binId: ID.allow(null),
        }),
      )
      .min(1)
      .max(100)
      .required(),
    evidenceKeys: EVIDENCE,
    notes: Joi.string().trim().max(500),
  }),
};

export const inspect = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    units: Joi.array()
      .items(
        Joi.object({
          unitId: ID.required(),
          grade: Joi.string().valid(...GRADES).required(),
          coldChainIntact: Joi.boolean(),
          note: Joi.string().trim().max(500),
        }),
      )
      .min(1)
      .max(200)
      .unique('unitId')
      .required(),
  }),
};

export const disposition = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    units: Joi.array()
      .items(
        Joi.object({
          unitId: ID.required(),
          action: Joi.string().valid(...ACTIONS).required(),
          note: NOTE.required(),
          borneBy: BORNE_BY.description('D-84: who pays; needed for DISPOSAL (RESTOCK = nobody, RTV = the vendor, HOLD = decided with the hold)'),
        }),
      )
      .min(1)
      .max(200)
      .unique('unitId')
      .required(),
  }),
};

// ── D-84 loss cases ──

export const lossList = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string()
      .pattern(new RegExp(`^(${LOSS_STATUSES.join('|')})(,(${LOSS_STATUSES.join('|')}))*$`))
      .message('one or more statuses, comma separated'),
    q: Joi.string().trim().max(30),
    limit: Joi.number().integer().min(1).max(100).default(20),
    cursor: Joi.string().max(400),
  }),
};
export const lossSubmit = {
  ...idParam,
  body: Joi.object({ expectedVersion: VERSION.required(), borneBy: BORNE_BY.required(), reason: REASON.required(), evidenceKeys: EVIDENCE }),
};
export const lossConfirm = {
  ...idParam,
  body: Joi.object({ expectedVersion: VERSION.required(), note: Joi.string().trim().max(500).allow(null) }),
};
export const lossFound = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    lines: Joi.array()
      .items(Joi.object({ allocationId: ID.required(), qty: Joi.number().integer().min(1).max(100_000).required() }))
      .min(1)
      .max(100)
      .unique('allocationId')
      .description('Units found per lot; left out = all missing units'),
    note: NOTE.required(),
  }),
};
