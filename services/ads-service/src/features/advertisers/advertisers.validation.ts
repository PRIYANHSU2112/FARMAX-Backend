import Joi from 'joi';

import { DAY, EXPECTED_VERSION, ID, PAGE, REASON, idParams } from '../../middleware/http.js';
import { LICENCE_TYPES } from './advertisers.types.js';

/** 15-character GSTIN (state code, PAN, entity, Z, checksum). */
export const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const fields = {
  name: Joi.string().trim().min(2).max(120).description('Trade name shown on bookings'),
  legalName: Joi.string().trim().min(2).max(160).description('Printed on tax invoices'),
  gstin: Joi.string()
    .trim()
    .uppercase()
    .pattern(GSTIN)
    .allow(null)
    .description('null = unregistered'),
  stateCode: Joi.string()
    .trim()
    .uppercase()
    .pattern(/^(\d{2}|[A-Z]{2})$/)
    .description('GST state of the billing address: "37" or "AP" (stored as "37")'),
  billingAddress: Joi.object({
    line1: Joi.string().trim().min(3).max(120).required(),
    line2: Joi.string().trim().max(120),
    city: Joi.string().trim().min(2).max(60).required(),
    district: Joi.string().trim().max(60),
    pinCode: Joi.string()
      .pattern(/^[1-9]\d{5}$/)
      .required(),
    state: Joi.string().trim().min(2).max(40).required(),
  }),
  licences: Joi.array()
    .items(
      Joi.object({
        type: Joi.string()
          .valid(...LICENCE_TYPES)
          .required(),
        number: Joi.string().trim().min(3).max(60).required(),
        expiresOn: DAY.required(),
      }),
    )
    .max(20)
    .description('The earliest expiry is the serving condition "licences valid"'),
  brandIds: Joi.array()
    .items(ID)
    .unique()
    .max(50)
    .description('Catalogue brands it may promote (PUBLISHED products of these brands)'),
  launchPartnerUntil: DAY.allow(null).description(
    'Launch-partner discount on bookings paid up to this day',
  ),
  kycVerified: Joi.boolean().description('true = KYC checked now by the caller; false = clear it'),
};

export const listAdvertisersSchema = {
  querystring: Joi.object({
    status: Joi.string().valid('ACTIVE', 'SUSPENDED', 'CLOSED'),
    q: Joi.string().trim().min(2).max(60),
    linked: Joi.boolean().description('D-79: false = not linked to a vendor yet'),
    ...PAGE,
  }),
};

export const getAdvertiserSchema = idParams;

export const createAdvertiserSchema = {
  body: Joi.object({
    ...fields,
    name: fields.name.required(),
    legalName: fields.legalName.required(),
    stateCode: fields.stateCode.required(),
    billingAddress: fields.billingAddress.required(),
    licences: fields.licences.default([]),
    brandIds: fields.brandIds.default([]),
  }),
};

export const updateAdvertiserSchema = {
  ...idParams,
  body: Joi.object({
    ...fields,
    expectedVersion: EXPECTED_VERSION,
    reason: REASON.required(),
    status: Joi.string()
      .valid('ACTIVE', 'SUSPENDED', 'CLOSED')
      .description(
        'SUSPENDED: no new bookings; running ones keep serving unless paused. CLOSED (final): only with no open booking, money request, payment or refund and zero wallet cash; the wallet bonus is forfeited.',
      ),
    statusReason: Joi.string()
      .trim()
      .max(500)
      .allow(null)
      .description('Note shown with the status; left out on a status change = the reason'),
  }).or(...Object.keys(fields), 'status', 'statusReason'),
};
