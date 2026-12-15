import Joi from 'joi';

import { EXPECTED_VERSION, ID, PAGE, REASON, idParams } from '../../middleware/http.js';

const GSTIN = Joi.string().trim().uppercase().pattern(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/).messages({ 'string.pattern.base': 'is not a valid GSTIN' });
const PAN = Joi.string().trim().uppercase().pattern(/^[A-Z]{5}\d{4}[A-Z]$/).messages({ 'string.pattern.base': 'is not a valid PAN' });
const CIN = Joi.string().trim().uppercase().pattern(/^[A-Z0-9]{21}$/).messages({ 'string.pattern.base': 'is not a valid CIN' });
export const PHONE = Joi.string().trim().pattern(/^\+[1-9]\d{7,14}$/).messages({ 'string.pattern.base': 'must be +<country><number>' });
export const ADDRESS = Joi.object({
  line1: Joi.string().trim().min(3).max(160).required(),
  line2: Joi.string().trim().max(160).allow('', null),
  city: Joi.string().trim().min(2).max(80).required(),
  district: Joi.string().trim().max(80).allow('', null),
  pinCode: Joi.string().pattern(/^\d{6}$/).required(),
  state: Joi.string().trim().min(2).max(60).required(),
});

export const listProfilesSchema = {
  querystring: Joi.object({
    q: Joi.string().trim().max(80),
    status: Joi.string().valid('ACTIVE', 'SUSPENDED', 'INACTIVE'),
    kycStatus: Joi.string().valid('LEGACY_UNVERIFIED', 'VERIFIED'),
    ...PAGE,
  }),
};

export const updateProfileSchema = {
  ...idParams,
  body: Joi.object({
    version: EXPECTED_VERSION,
    reason: REASON.required(),
    tradeName: Joi.string().trim().min(2).max(120),
    stateCode: Joi.string().pattern(/^\d{2}$/),
    address: ADDRESS,
    contactName: Joi.string().trim().min(2).max(120).allow(null),
    phone: PHONE.allow(null),
    email: Joi.string().trim().lowercase().email().max(254).allow(null),
    categoryIds: Joi.array().items(ID.required()).max(50).unique(),
    legalName: Joi.string().trim().min(2).max(160),
    gstin: GSTIN.allow(null),
    pan: PAN.allow(null),
    cin: CIN.allow(null),
    signatoryName: Joi.string().trim().min(2).max(120).allow(null),
    signatoryAadhaarLast4: Joi.string().pattern(/^\d{4}$/).allow(null),
  }).min(3),
};

export const statusSchema = { ...idParams, body: Joi.object({ version: EXPECTED_VERSION, reason: REASON.required() }) };

export const documentTypeSchema = {
  params: Joi.object({ key: Joi.string().pattern(/^[a-z][a-z0-9_]{1,39}$/).required() }),
  body: Joi.object({
    label: Joi.string().trim().min(2).max(120).required(),
    kind: Joi.string().valid('DOCUMENT', 'LICENCE', 'CERTIFICATION').required(),
    categoryIds: Joi.array().items(ID.required()).max(200).unique().default([]),
    mandatory: Joi.boolean().default(true),
    requiresExpiry: Joi.boolean().default(false),
    active: Joi.boolean().default(true),
    sortOrder: Joi.number().integer().min(0).max(1000).default(0),
    reason: REASON.required(),
  }),
};

export const reasonCodeSchema = {
  params: Joi.object({ type: Joi.string().pattern(/^[A-Z][A-Z_]{1,29}$/).required(), code: Joi.string().pattern(/^[A-Z0-9][A-Z0-9_]{0,39}$/).required() }),
  body: Joi.object({
    label: Joi.string().trim().min(2).max(160).required(),
    active: Joi.boolean().default(true),
    sortOrder: Joi.number().integer().min(0).max(1000).default(0),
    reason: REASON.required(),
  }),
};

export const documentTypesQuery = { querystring: Joi.object({ categoryId: ID }) };
export const reasonCodesQuery = { querystring: Joi.object({ type: Joi.string().pattern(/^[A-Z][A-Z_]{1,29}$/) }) };
