import Joi from 'joi';

import { ID, VERSION } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';

const NOTE = Joi.string().trim().max(500).allow(null, '');
const RECEIPT = Joi.string().trim().min(20).max(4000);
const CHECK_TYPES = ['VET_RX', 'DRUG_LICENCE', 'RESTRICTED_PERMIT', 'FARMER_DECLARATION', 'COA'];

export const whQuery = { querystring: Joi.object({ warehouseId: ID }) };
export const casesQuery = {
  querystring: Joi.object({
    status: Joi.string().valid(
      'PENDING',
      'FLAGGED',
      'ON_HOLD',
      'APPROVED',
      'REJECTED',
      'NOT_REQUIRED',
    ),
    q: Joi.string().trim().min(1).max(40),
    warehouseId: ID,
    ...PAGING,
  }),
};
export const caseParams = { params: Joi.object({ id: ID.required() }) };
export const checkParams = { params: Joi.object({ id: ID.required(), checkId: ID.required() }) };

export const documentSchema = {
  ...caseParams,
  body: Joi.object({
    checkId: ID.required(),
    receipt: RECEIPT.required(),
    documentNo: Joi.string().trim().max(60).allow(null),
    issuerName: Joi.string().trim().max(120).allow(null),
    issuerRegNo: Joi.string().trim().max(60).allow(null),
    validUntil: Joi.string()
      .pattern(/^\d{4}-\d{2}-\d{2}$/)
      .allow(null),
    note: NOTE,
  }),
};
export const evidenceSchema = {
  ...caseParams,
  body: Joi.object({
    docType: Joi.string().valid('RX_SCAN', 'LICENCE', 'DECLARATION', 'OTHER').required(),
    receipt: RECEIPT.required(),
    checkId: ID.allow(null),
    note: NOTE,
  }),
};
export const checkDecisionSchema = {
  ...checkParams,
  body: Joi.object({ decision: Joi.string().valid('VERIFIED', 'REJECTED').required(), note: NOTE }),
};
export const inspectorSchema = {
  ...caseParams,
  body: Joi.object({ inspectorUserId: ID.allow(null).required() }),
};
export const noteSchema = {
  ...caseParams,
  body: Joi.object({ body: Joi.string().trim().min(2).max(1000).required() }),
};
export const requestSchema = {
  ...checkParams,
  body: Joi.object({ channel: Joi.string().valid('SMS', 'IN_APP', 'WHATSAPP').default('SMS') })
    .empty(null)
    .default({}),
};
export const decisionSchema = {
  ...caseParams,
  body: Joi.object({
    decision: Joi.string().valid('APPROVE', 'HOLD', 'REJECT').required(),
    note: NOTE,
    expectedVersion: VERSION.required(),
  }),
};
export const waiverSchema = {
  ...caseParams,
  body: Joi.object({
    authorizationNo: Joi.string().trim().min(3).max(60).required(),
    receipt: RECEIPT.allow(null),
    totpCode: Joi.string()
      .pattern(/^\d{6}$/)
      .required(),
    checkIds: Joi.array().items(ID).min(1).max(20),
    note: NOTE,
  }),
};
const RULE_KEY = Joi.string()
  .trim()
  .pattern(/^[A-Z][A-Z0-9_]{1,39}$/);
const APPLIES = Joi.object({
  drugSchedules: Joi.array().items(Joi.string().trim().max(4)).max(10),
  antimicrobial: Joi.boolean(),
  vetConsult: Joi.boolean(),
  hazardous: Joi.boolean(),
  hazardClasses: Joi.array().items(Joi.string().trim().max(40)).max(20),
}).min(1);
const CHECKS = Joi.array()
  .items(Joi.string().valid(...CHECK_TYPES))
  .min(1)
  .unique();
const RULE_FIELDS = {
  name: Joi.string().trim().min(3).max(120),
  appliesWhen: APPLIES,
  requiredChecks: CHECKS,
  legalBasis: Joi.string().trim().max(200).allow(null),
  periodLimitQty: Joi.number().integer().min(1).allow(null),
  isActive: Joi.boolean(),
  effectiveFrom: Joi.date().iso().raw(),
};
const REASON = Joi.string().trim().min(5).max(500);
const versionOnly = { params: caseParams.params, body: Joi.object({ expectedVersion: VERSION.required() }) };

/** D-77 W20.06 rule versions. */
export const rulesQuery = {
  querystring: Joi.object({
    ruleKey: RULE_KEY,
    status: Joi.string().pattern(/^(DRAFT|PENDING_APPROVAL|APPROVED|REJECTED)(,(DRAFT|PENDING_APPROVAL|APPROVED|REJECTED))*$/),
    ...PAGING,
  }),
};
export const ruleCreateSchema = {
  body: Joi.object({
    ruleKey: RULE_KEY.required(),
    ...RULE_FIELDS,
    name: RULE_FIELDS.name.required(),
    appliesWhen: APPLIES.required(),
    requiredChecks: CHECKS.required(),
    effectiveFrom: RULE_FIELDS.effectiveFrom.required(),
  }),
};
export const rulePatchSchema = {
  params: caseParams.params,
  body: Joi.object({ expectedVersion: VERSION.required(), ...RULE_FIELDS }).min(2),
};
export const ruleSubmitSchema = versionOnly;
export const ruleApproveSchema = {
  params: caseParams.params,
  body: Joi.object({ expectedVersion: VERSION.required(), note: NOTE }),
};
export const ruleRejectSchema = {
  params: caseParams.params,
  body: Joi.object({ expectedVersion: VERSION.required(), reason: REASON.required() }),
};

/** D-77 W20.07 buyer licence register. */
export const licencesQuery = {
  querystring: Joi.object({ customerUserId: ID, q: Joi.string().trim().min(2).max(60), ...PAGING }),
};

/** D-77 W20.01 queue + review marks. */
export const queueQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    type: Joi.string().valid('ORD', 'EWB', 'TRF', 'RTV'),
    q: Joi.string().trim().min(1).max(40),
    ...PAGING,
  }),
};
const YMD = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const PAGE = { page: Joi.number().integer().min(1).max(500).default(1), limit: Joi.number().integer().min(1).max(100).default(20) };
/** D-78 N20 */
export const auditListQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    from: YMD,
    to: YMD,
    entityType: Joi.string().valid('compliance_case', 'eway_bill', 'compliance_rule'),
    actorId: ID,
    ...PAGE,
  }),
};
/** D-78 N22 */
export const rxQuery = {
  querystring: Joi.object({ warehouseId: ID, q: Joi.string().trim().min(2).max(60), validOn: YMD, ...PAGE }),
};
/** D-78 N21 */
export const documentsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    docType: Joi.string().valid('INVOICE', 'CHALLAN', 'EWAY_BILL', 'LR_COPY'),
    status: Joi.string().valid('ACTIVE', 'CANCELLED'),
    q: Joi.string().trim().min(1).max(40),
    from: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/),
    to: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/),
    cursor: PAGING.cursor,
    limit: PAGING.limit,
  }),
};
export const reviewSchema = {
  body: Joi.object({
    targetType: Joi.string().valid('CASE', 'EWAY_BILL', 'TRANSFER_DOC', 'VENDOR_RETURN').required(),
    targetId: ID.required(),
    remarks: REASON.required(),
  }),
};

/** D-77 W20.03 e-way bill register. */
export const ewayQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('ACTIVE', 'EXPIRING', 'EXPIRED', 'CANCELLED'),
    subjectType: Joi.string().valid('SHIPMENT', 'TRANSFER', 'RTV'),
    q: Joi.string().trim().min(2).max(40),
    ...PAGING,
  }),
};
export const ewayPartBSchema = {
  params: caseParams.params,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    vehicleNo: Joi.string()
      .trim()
      .pattern(/^[A-Za-z]{2}\s?\d{1,2}\s?[A-Za-z]{0,3}\s?\d{1,4}$/)
      .required()
      .messages({ 'string.pattern.base': 'must be a vehicle registration number, e.g. AP39TB1234' }),
    reason: REASON.required(),
  }),
};
export const ewayExtendSchema = {
  params: caseParams.params,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    validUntil: Joi.date().iso().raw().required(),
    reason: REASON.required(),
    remainingKm: Joi.number().integer().min(1).max(4000).required(),
    currentPlace: Joi.string().trim().min(2).max(120).required(),
  }),
};
export const inspectorPutSchema = {
  params: Joi.object({ userId: ID.required() }),
  body: Joi.object({
    displayName: Joi.string().trim().min(2).max(120).required(),
    title: Joi.string().trim().max(120).allow(null),
    govtRegNo: Joi.string().trim().max(60).allow(null),
    photoReceipt: RECEIPT.allow(null),
    onDuty: Joi.boolean(),
  }),
};
export const auditQuery = {
  querystring: Joi.object({
    status: Joi.string().valid('PENDING', 'FLAGGED', 'ON_HOLD', 'APPROVED', 'REJECTED'),
    warehouseId: ID,
  }),
};
