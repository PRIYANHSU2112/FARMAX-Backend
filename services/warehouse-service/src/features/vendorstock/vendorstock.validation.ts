import Joi from 'joi';

import { ID, REASON, VERSION, idParams } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';

const DAY = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).messages({ 'string.pattern.base': 'must be a date YYYY-MM-DD' });
const Q = Joi.string().trim().min(1).max(60);
const LIST = { cursor: PAGING.cursor, limit: PAGING.limit };
const RUPEES = Joi.number().min(0).max(10_000_000).precision(2);

export { idParams };

/** D-79 P7 vendor routes. */
export const consignmentsQuery = {
  querystring: Joi.object({
    status: Joi.string().valid('open', 'closed'),
    state: Joi.string().valid('settled', 'soldNotSettled', 'unsoldInDate', 'flagged'),
    q: Q,
    from: DAY,
    to: DAY,
    ...LIST,
  }),
};
export const inventoryQuery = {
  querystring: Joi.object({ node: ID, status: Joi.string().valid('AVAILABLE', 'QUARANTINED', 'EXPIRED'), q: Q, ...LIST }),
};
export const binMapParams = { params: Joi.object({ nodeId: ID.required(), zoneId: ID.required() }) };
export const binParams = { params: Joi.object({ binId: ID.required() }) };
export const discrepancySchema = {
  body: Joi.object({
    item: Joi.string().trim().min(2).max(200).required(),
    batch: Joi.string().trim().min(1).max(40).required(),
    bin: Joi.string().trim().max(24),
    expectedUnits: Joi.number().integer().min(0).max(1_000_000).required(),
    seenUnits: Joi.number().integer().min(0).max(1_000_000).required(),
    note: Joi.string().trim().max(500),
  }),
};
export const exportQuery = { querystring: Joi.object({ format: Joi.string().valid('xlsx', 'pdf').default('xlsx'), node: ID }) };
export const expiryQuery = {
  querystring: Joi.object({ tier: Joi.string().valid('GREEN', 'AMBER', 'RED', 'EXPIRED'), node: ID, q: Q, ...LIST }),
};
export const pageQuery = { querystring: Joi.object(LIST) };
export const incidentsQuery = {
  querystring: Joi.object({ status: Joi.string().valid('AWAITING_ELECTION', 'RETURN_CHOSEN', 'DESTROY_CHOSEN', 'CLOSED'), from: DAY, to: DAY, ...LIST }),
};
export const electionSchema = {
  ...idParams,
  body: Joi.object({ election: Joi.string().valid('RETURN', 'DESTROY').required(), note: Joi.string().trim().max(500).allow(null, '') }),
};

/** Staff routes (warehouse panel / admin panel). */
const INCIDENT_STATUS = 'AWAITING_ELECTION|RETURN_CHOSEN|DESTROY_CHOSEN|CLOSED|CANCELLED';
export const staffIncidentsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    vendorId: ID,
    status: Joi.string().pattern(new RegExp(`^(${INCIDENT_STATUS})(,(${INCIDENT_STATUS}))*$`)),
    from: DAY,
    to: DAY,
    ...LIST,
  }),
};
export const dispositionsQuery = { querystring: Joi.object({ warehouseId: ID, vendorId: ID, ...LIST }) };
export const incidentCreateSchema = {
  body: Joi.object({
    sourceType: Joi.string().valid('VARIANCE', 'HOLD').required().description('VARIANCE = a DAMAGED receiving variance; HOLD = a quality hold'),
    sourceId: ID.required(),
    responsibility: Joi.string().valid('VENDOR', 'FARMX', 'CARRIER').required().description('VENDOR = inbound damage, FARMX = in storage, CARRIER = transit'),
    returnFreight: RUPEES.required().description('Quote shown to the vendor for a return (₹)'),
    destructionFee: RUPEES.required().description('Quote shown to the vendor for certified destruction (₹)'),
    note: Joi.string().trim().max(500).allow(null, ''),
  }),
};
export const executeSchema = {
  ...idParams,
  body: Joi.object({
    dispositionId: ID.required().description('RETURN: the return to vendor (dispatched / closed); DESTROY: the write-off (posted, certificate attached)'),
    expectedVersion: VERSION.required(),
  }),
};
export const cancelSchema = { ...idParams, body: Joi.object({ reason: REASON.required(), expectedVersion: VERSION.required() }) };
export const nodeParams = { params: Joi.object({ nodeId: ID.required() }) };

/** D-79 P8 internal reads (vendor-service). */
export const internalBatchesSchema = {
  hide: true,
  params: Joi.object({ vendorId: ID.required() }),
  querystring: Joi.object({ districts: Joi.string().trim().max(1_000) }),
};
export const internalVendorSchema = { hide: true, params: Joi.object({ vendorId: ID.required() }) };
export const internalSearchSchema = { ...internalVendorSchema, querystring: Joi.object({ q: Joi.string().trim().min(2).max(60).required() }) };
export const internalLotsSchema = {
  hide: true,
  params: Joi.object({ vendorId: ID.required() }),
  querystring: Joi.object({ dueWithinDays: Joi.number().integer().min(-3_650).max(36_500).default(0) }),
};
