import Joi from 'joi';

import { ID, VERSION } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';
import { SOR_MAX_DAYS } from '../stock/index.js';

const REASON = Joi.string().trim().min(5).max(500);
const NOTE = Joi.string().trim().max(500).allow(null, '');
const MODEL = Joi.string().valid('SOR', 'FARMX', 'JIT');
const TRIGGER = Joi.string().valid('RESERVATION', 'DISPATCH', 'DELIVERY', 'FULFILMENT');
/** D-84: goods on sale or return go back within six months; no rule may be longer. */
const WINDOW = Joi.number().integer().min(30).max(SOR_MAX_DAYS);
const DAY = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).messages({ 'string.pattern.base': 'must be a date YYYY-MM-DD' });
const STATUSES = 'DRAFT|PENDING_APPROVAL|ACTIVE|SUPERSEDED|REJECTED';
const idParams = { params: Joi.object({ id: ID.required() }) };

/** D-77 W19.02 ownership rules. */
export const rulesQuery = {
  querystring: Joi.object({
    vendorId: ID,
    variantId: ID,
    status: Joi.string().pattern(new RegExp(`^(${STATUSES})(,(${STATUSES}))*$`)),
    ...PAGING,
  }),
};
export const ruleIdParams = idParams;
export const ruleCreateSchema = {
  body: Joi.object({
    vendorId: ID.required(),
    variantId: ID.required(),
    model: MODEL.required(),
    titleTrigger: TRIGGER.default('FULFILMENT'),
    returnWindowDays: WINDOW.default(SOR_MAX_DAYS),
    note: NOTE,
  }),
};
export const rulePatchSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: VERSION.required(), model: MODEL, titleTrigger: TRIGGER, returnWindowDays: WINDOW, note: NOTE }).min(2),
};
export const ruleSubmitSchema = { ...idParams, body: Joi.object({ expectedVersion: VERSION.required() }) };
export const ruleApproveSchema = { ...idParams, body: Joi.object({ expectedVersion: VERSION.required(), note: NOTE }) };
export const ruleRejectSchema = { ...idParams, body: Joi.object({ expectedVersion: VERSION.required(), reason: REASON.required() }) };

/** D-77 W19.03 title events. */
export const titleEventsQuery = {
  querystring: Joi.object({
    vendorId: ID,
    warehouseId: ID,
    kind: Joi.string().valid('TRANSFER', 'REVERSAL', 'LOSS', 'KEPT'),
    reviewed: Joi.boolean(),
    from: DAY,
    to: DAY,
    ...PAGING,
  }),
};
export const timelineQuery = {
  querystring: Joi.object({ shipmentId: ID, batchId: ID }).xor('shipmentId', 'batchId'),
};
export const titleReviewSchema = { ...idParams, body: Joi.object({ remarks: REASON.required() }) };

/** D-77 W19.01 attestation · W19.06 returns due. */
export const ownershipReviewSchema = { body: Joi.object({ warehouseId: ID, remarks: REASON.required() }) };
export const sorDueQuery = {
  querystring: Joi.object({ vendorId: ID, warehouseId: ID, dueWithin: Joi.number().integer().min(0).max(180).default(30), ...PAGING }),
};
