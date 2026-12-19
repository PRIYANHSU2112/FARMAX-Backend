import Joi from 'joi';

import {
  DISTRICT,
  ID,
  PAGE,
  PIN_CODE,
  REASON,
  STATE_CODE,
  VERSION,
  idParams,
} from '../../middleware/http.js';
import {
  WAREHOUSE_DOC_TYPES,
  REVIEWABLE_FIELDS,
  TEMP_CLASSES,
  WAREHOUSE_STATUSES,
  WAREHOUSE_TYPES,
} from './warehouses.types.js';

/** Same rule as the database CHECK and inventory's copy. */
export const CODE = Joi.string()
  .trim()
  .uppercase()
  .pattern(/^[A-Z0-9][A-Z0-9_-]{1,19}$/)
  .messages({ 'string.pattern.base': 'must be 2–20 letters, digits, "-" or "_"' });

/** 10-digit Indian mobile, optionally with +91 (stored as +91…). */
const PHONE = Joi.string()
  .trim()
  .pattern(/^(\+91)?[6-9]\d{9}$/)
  .messages({ 'string.pattern.base': 'must be a 10-digit mobile number' });

const CAPACITY = Joi.object({
  value: Joi.number().positive().max(1_000_000_000).required(),
  unit: Joi.string().valid('KG', 'TONNES').default('KG'),
}).description('Storage capacity; stored in kg');

const RECEIPT = Joi.string()
  .max(4000)
  .description('media-service upload receipt (purpose wms_document)');

const DOCUMENTS = Joi.array()
  .items(
    Joi.object({
      docType: Joi.string()
        .valid(...WAREHOUSE_DOC_TYPES)
        .required(),
      receipt: RECEIPT.required(),
    }),
  )
  .max(WAREHOUSE_DOC_TYPES.length)
  .unique('docType')
  .description('D-78: firm documents; a type sent again replaces its file');

const BANK = {
  holderName: Joi.string().trim().min(2).max(120).required(),
  accountNumber: Joi.string()
    .trim()
    .pattern(/^\d{9,18}$/)
    .required()
    .messages({ 'string.pattern.base': 'must be 9–18 digits' }),
  ifsc: Joi.string()
    .trim()
    .uppercase()
    .pattern(/^[A-Z]{4}0[A-Z0-9]{6}$/)
    .required()
    .messages({ 'string.pattern.base': 'must be a valid IFSC (e.g. SBIN0001234)' }),
  proofReceipt: RECEIPT.allow(null).description(
    'Cancelled cheque / passbook; omitted keeps the stored file',
  ),
};

const fields = {
  name: Joi.string().trim().min(3).max(120),
  type: Joi.string().valid(...WAREHOUSE_TYPES),
  parentWarehouseId: ID.allow(null).description(
    'Depots only: the live central warehouse (default when omitted)',
  ),
  managerUserId: ID.allow(null).description('A staff user (auth-service)'),
  phone: PHONE.allow(null),
  email: Joi.string().trim().lowercase().email().max(254).allow(null),
  addressLine: Joi.string().trim().min(5).max(250),
  landmark: Joi.string().trim().max(120).allow(null, ''),
  city: Joi.string().trim().min(2).max(80),
  stateCode: STATE_CODE,
  gstin: Joi.string()
    .trim()
    .uppercase()
    .length(15)
    .allow(null)
    .description('D-77: GSTIN of this warehouse (state code must match)'),
  pinCode: PIN_CODE,
  latitude: Joi.number().min(-90).max(90).precision(6).allow(null),
  longitude: Joi.number().min(-180).max(180).precision(6).allow(null),
  tagline: Joi.string().trim().max(80).allow(null, ''),
  totalAreaSqft: Joi.number().integer().min(1).max(100_000_000).allow(null),
  capacity: CAPACITY.allow(null),
  temperatureClasses: Joi.array()
    .items(Joi.string().valid(...TEMP_CLASSES))
    .min(1)
    .unique(),
  isAllocatable: Joi.boolean(),
  priority: Joi.number().integer().min(1).max(10_000),
  servesAllPins: Joi.boolean().description(
    'D-80: also serve every PIN outside the coverage list (central backup)',
  ),
  allPinsPriority: Joi.number()
    .integer()
    .min(1)
    .max(10_000)
    .description('D-80: coverage priority of the all-PINs backup (higher = tried later)'),
};

const listFilters = {
  q: Joi.string().trim().min(1).max(60).description('Code, name or city'),
  type: Joi.string().valid(...WAREHOUSE_TYPES),
  status: Joi.string().valid(...WAREHOUSE_STATUSES),
  stateCode: STATE_CODE,
  city: Joi.string().trim().min(2).max(80),
};

export const listWarehousesSchema = { querystring: Joi.object({ ...PAGE, ...listFilters }) };
export const exportWarehousesSchema = { querystring: Joi.object(listFilters) };
export const codeAvailabilitySchema = { querystring: Joi.object({ code: CODE.required() }) };
export const getWarehouseSchema = idParams;

export const createWarehouseSchema = {
  body: Joi.object({
    ...fields,
    code: CODE.required(),
    name: fields.name.required(),
    type: fields.type.required(),
    addressLine: fields.addressLine.required(),
    city: fields.city.required(),
    district: DISTRICT.required(),
    stateCode: fields.stateCode.required(),
    pinCode: fields.pinCode.required(),
    temperatureClasses: fields.temperatureClasses.required(),
    documents: DOCUMENTS,
    bankAccount: Joi.object(BANK).description('D-78 D11: needs GLOBAL warehouse.bank_manage'),
  }),
};

export const updateWarehouseSchema = {
  ...idParams,
  body: Joi.object({
    ...fields,
    district: DISTRICT,
    documents: DOCUMENTS.min(1),
    expectedVersion: VERSION.required(),
    confirm: Joi.array()
      .items(Joi.string().valid(...REVIEWABLE_FIELDS))
      .unique()
      .description('Imported values confirmed as correct (removed from reviewFields)'),
    reason: REASON,
  })
    .or(...Object.keys(fields), 'district', 'confirm', 'documents')
    .messages({ 'object.missing': 'change or confirm at least one field' }),
};

export const statusSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: VERSION.required(), reason: REASON }),
};

export const discardSchema = {
  ...idParams,
  querystring: Joi.object({ expectedVersion: VERSION.required() }),
};

/** D-78 D11. */
export const bankAccountGetSchema = idParams;
export const bankAccountPutSchema = {
  ...idParams,
  body: Joi.object({
    ...BANK,
    expectedVersion: Joi.number()
      .integer()
      .min(0)
      .required()
      .description('0 when there is no account yet'),
    reason: REASON.required(),
  }),
};
