import Joi from 'joi';

import { DAY, EXPECTED_VERSION, ID, PAGE, REASON, idParams } from '../../middleware/http.js';

const GSTIN = Joi.string()
  .trim()
  .uppercase()
  .pattern(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/)
  .messages({ 'string.pattern.base': 'must be a 15-character GSTIN' });
const PAN = Joi.string()
  .trim()
  .uppercase()
  .pattern(/^[A-Z]{5}\d{4}[A-Z]$/)
  .messages({ 'string.pattern.base': 'must be a 10-character PAN' });
const CIN = Joi.string()
  .trim()
  .uppercase()
  .pattern(/^[LU]\d{5}[A-Z]{2}\d{4}[A-Z]{3}\d{6}$/)
  .messages({ 'string.pattern.base': 'must be a 21-character CIN' });
/** 10-digit Indian mobile (or +91…); stored E.164. */
const MOBILE = Joi.string()
  .trim()
  .pattern(/^(\+91)?[6-9]\d{9}$/)
  .messages({ 'string.pattern.base': 'must be a 10-digit Indian mobile number' });
const RECEIPT = Joi.string().trim().max(4000).required().description('Signed receipt from `POST /v1/upload?purpose=vendor_kyc` (send `X-Applicant-Ticket`).');
const DOC_TYPE = Joi.string().trim().max(40).required();
/** Same limits as the ads billing address (the approval saga sends it there). */
const APP_ADDRESS = Joi.object({
  line1: Joi.string().trim().min(3).max(120).required(),
  line2: Joi.string().trim().max(120).empty(''),
  city: Joi.string().trim().min(2).max(60).required(),
  district: Joi.string().trim().max(60).empty(''),
  pinCode: Joi.string()
    .pattern(/^[1-9]\d{5}$/)
    .required(),
  state: Joi.string().trim().min(2).max(40).required(),
});

const draftBody = {
  companyName: Joi.string().trim().min(2).max(160).required(),
  registeredAddress: Joi.string().trim().min(10).max(500).required(),
  companyEmail: Joi.string().trim().email().max(254).required(),
  gstin: GSTIN.required(),
  contactName: Joi.string().trim().min(2).max(120).required(),
  contactEmail: Joi.string().trim().email().max(254).required(),
  mobile: MOBILE.required(),
  categories: Joi.array().items(ID.required()).max(30).unique().default([]),
};

export const createSchema = { body: Joi.object(draftBody) };
export const updateSchema = { ...idParams, body: Joi.object({ ...draftBody, expectedVersion: Joi.number().integer().min(0) }) };
export const checkGstinSchema = { querystring: Joi.object({ gstin: GSTIN.required() }) };
export const otpSendSchema = {
  ...idParams,
  body: Joi.object({
    signatoryName: Joi.string().trim().min(2).max(120).required(),
    aadhaarLast4: Joi.string()
      .pattern(/^\d{4}$/)
      .required()
      .description('Last 4 digits only: the full Aadhaar number is never sent or stored.'),
  }),
};
const OTP = Joi.string()
  .pattern(/^\d{6}$/)
  .required();
export const otpVerifySchema = { ...idParams, body: Joi.object({ otp: OTP }) };
export const documentSchema = { ...idParams, body: Joi.object({ type: DOC_TYPE, receipt: RECEIPT }) };
export const certificationSchema = {
  ...idParams,
  body: Joi.object({
    type: DOC_TYPE,
    number: Joi.string().trim().max(60),
    label: Joi.string().trim().max(120),
    validUntil: DAY,
    receipt: RECEIPT,
  }),
};
export const docParams = { params: Joi.object({ id: ID.required(), docId: ID.required() }) };
export const reuploadSchema = { ...docParams, body: Joi.object({ receipt: RECEIPT }) };
export const submitSchema = {
  ...idParams,
  body: Joi.object({ consent: Joi.boolean().valid(true).required().description('The applicant accepts the verification terms.'), expectedVersion: Joi.number().integer().min(0) }),
};
export const resumeRequestSchema = {
  body: Joi.object({ mobile: MOBILE, email: Joi.string().trim().email().max(254) }).xor('mobile', 'email'),
};
const RESUME_TOKEN = Joi.string().trim().max(600).required();
export const resumeStartSchema = { body: Joi.object({ token: RESUME_TOKEN }) };
export const resumeVerifySchema = { body: Joi.object({ token: RESUME_TOKEN, otp: OTP }) };
export const acknowledgeSchema = {
  body: Joi.object({
    documentKey: Joi.string().valid('LISTING_GUIDE', 'VERIFICATION_TERMS').required(),
    documentVersion: Joi.string().trim().pattern(/^[\w.-]{1,20}$/).required(),
  }),
};

// ── staff ──

export const queueSchema = {
  querystring: Joi.object({
    status: Joi.string().valid('DRAFT', 'ABANDONED', 'SUBMITTED', 'IN_REVIEW', 'RETURNED', 'APPROVING', 'APPROVED', 'REJECTED'),
    q: Joi.string().trim().max(160),
    ...PAGE,
  }),
};
const versionReason = Joi.object({ expectedVersion: EXPECTED_VERSION, reason: REASON.required() });
export const versionReasonSchema = { ...idParams, body: versionReason };
export const kycSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    legalName: Joi.string().trim().min(2).max(160).required(),
    pan: PAN.required(),
    cin: CIN.allow(null),
    kycGstin: GSTIN.required(),
    stateCode: Joi.string()
      .pattern(/^\d{2}$/)
      .required()
      .description('2-digit GST state code ("37" = Andhra Pradesh)'),
    address: APP_ADDRESS.required(),
    note: Joi.string().trim().max(500).allow(null, ''),
    reason: REASON.required(),
  }),
};
export const reviewDocumentSchema = {
  ...docParams,
  body: Joi.object({
    decision: Joi.string().valid('ACCEPT', 'RETURN').required(),
    problem: Joi.string().trim().max(300).allow(null, ''),
    reason: REASON.required(),
  }),
};
export const registryCheckSchema = {
  ...idParams,
  body: Joi.object({
    check: Joi.string().valid('GSTIN', 'CIN', 'PAN', 'DRUG_LICENCE', 'FSSAI', 'OTHER').required(),
    source: Joi.string().trim().min(3).max(200).required(),
    result: Joi.string().valid('PASS', 'FAIL', 'PENDING').required(),
    checkedAt: Joi.date().iso().max('now').required(),
    note: Joi.string().trim().max(500).allow(null, ''),
  }),
};
export const signOffSchema = { params: Joi.object({ id: ID.required(), checkId: ID.required() }), body: Joi.object({ reason: REASON.required() }) };
export const returnSchema = { ...idParams, body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: Joi.string().trim().min(10).max(1000).required() }) };
export const erasureRequestSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: EXPECTED_VERSION, requestRef: Joi.string().trim().min(3).max(120).required().description('Reference of the written request (letter / email id).'), reason: REASON.required() }),
};
