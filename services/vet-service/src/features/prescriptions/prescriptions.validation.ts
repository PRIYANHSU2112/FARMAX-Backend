import { statsQuery } from '@farmx/common/stats';
import Joi from 'joi';

import { CODE, DATE, ID, PAGE, REASON, RECEIPT, idParams } from '../../middleware/http.js';
import {
  DOSE_UNITS,
  OUTSIDE_RX_STATUSES,
  RX_FREQUENCIES,
  RX_ROUTES,
  RX_STATUSES,
  RX_WARNING_TYPES,
} from './prescriptions.types.js';

const DECIMAL = Joi.string()
  .pattern(/^\d{1,9}(\.\d{1,3})?$/)
  .messages({
    'string.pattern.base': 'must be a decimal string, e.g. "20" or "1.600"',
  });
const LIST_PAGE = { ...PAGE, cursor: ID };
const DAYS = Joi.number().integer().min(0).max(365);

const ITEM = Joi.object({
  variantId: ID.required(),
  dose: DECIMAL.required(),
  doseUnit: Joi.string()
    .valid(...DOSE_UNITS)
    .required(),
  route: Joi.string()
    .valid(...RX_ROUTES)
    .required(),
  frequency: Joi.string()
    .valid(...RX_FREQUENCIES)
    .required(),
  durationDays: Joi.number().integer().min(1).max(120).required(),
  avgWeightKg: DECIMAL,
  waterLitresPerDay: DECIMAL,
  feedKgPerDay: DECIMAL,
  withdrawalEggDays: DAYS,
  withdrawalMeatDays: DAYS,
  quantityOverride: DECIMAL,
  overrideReason: Joi.string().trim().max(300),
  instructions: Joi.string().trim().max(500),
});

const DRAFT = Joi.object({
  farmId: ID.required(),
  consultationId: ID,
  provisionalDiagnosis: Joi.string().trim().min(3).max(300).required(),
  isAntimicrobial: Joi.boolean(),
  notes: Joi.string().trim().max(1000),
  validDays: Joi.number().integer().min(1).max(90),
  flocks: Joi.array()
    .items(Joi.object({ flockId: ID.required(), affectedCount: Joi.number().integer().min(1) }))
    .min(1)
    .max(10)
    .required(),
  items: Joi.array().items(ITEM).min(1).max(12).required(),
  repeat: Joi.object({
    everyDays: Joi.number().integer().min(1).max(90).required(),
    totalCycles: Joi.number().integer().min(2).max(12).required(),
  }),
  supersedesId: ID,
});

const ACKS = Joi.array()
  .items(
    Joi.object({
      type: Joi.string()
        .valid(...RX_WARNING_TYPES)
        .required(),
      lineNo: Joi.number().integer().min(1),
      overrideReason: Joi.string().trim().min(5).max(300).required(),
    }),
  )
  .max(50)
  .default([]);

export const draftSchema = { body: DRAFT };
export const updateDraftSchema = { ...idParams, body: DRAFT };
export const issueSchema = {
  ...idParams,
  body: Joi.object({ acknowledgements: ACKS }).empty(Joi.valid(null, '')).default({}),
};
export const reasonSchema = { ...idParams, body: Joi.object({ reason: REASON.required() }) };

export const outcomeSchema = {
  ...idParams,
  body: Joi.object({
    initialAssessment: Joi.string().trim().max(1000).allow(null),
    recoveryRatePct: DECIMAL.allow(null),
    mortalityStoppedDay: Joi.number().integer().min(0).max(365).allow(null),
    waterIntakePct: DECIMAL.allow(null),
    notes: Joi.string().trim().max(1000).allow(null),
    clearanceCertifiedOn: DATE.allow(null),
    clearanceText: Joi.string().trim().max(500).allow(null),
  }).min(1),
};

const TEMPLATE_ITEM = Joi.object({
  variantId: ID.required(),
  dose: DECIMAL.required(),
  doseUnit: Joi.string()
    .valid(...DOSE_UNITS)
    .required(),
  route: Joi.string()
    .valid(...RX_ROUTES)
    .required(),
  frequency: Joi.string()
    .valid(...RX_FREQUENCIES)
    .required(),
  durationDays: Joi.number().integer().min(1).max(120).required(),
  withdrawalEggDays: DAYS.allow(null),
  withdrawalMeatDays: DAYS.allow(null),
  instructions: Joi.string().trim().max(500).allow(null),
});

export const createTemplateSchema = {
  body: Joi.object({
    name: Joi.string().trim().min(3).max(120).required(),
    diseaseCode: CODE.allow(null),
    notes: Joi.string().trim().max(500).allow(null),
    items: Joi.array().items(TEMPLATE_ITEM).min(1).max(12).required(),
  }),
};

export const updateTemplateSchema = {
  ...idParams,
  body: Joi.object({
    name: Joi.string().trim().min(3).max(120),
    diseaseCode: CODE.allow(null),
    notes: Joi.string().trim().max(500).allow(null),
    active: Joi.boolean(),
    items: Joi.array().items(TEMPLATE_ITEM).min(1).max(12),
  }).min(1),
};

export const farmerListSchema = {
  querystring: Joi.object({
    farmId: ID.required(),
    filter: Joi.string().valid('ALL', 'ACTIVE', 'PARTLY_DISPENSED', 'ANTIMICROBIAL').default('ALL'),
    ...LIST_PAGE,
  }),
};

export const statsSchema = { querystring: statsQuery() };

export const adminListSchema = {
  querystring: Joi.object({
    status: Joi.string().valid(...RX_STATUSES.filter((s) => s !== 'DRAFT')),
    vetId: ID,
    farmId: ID,
    antimicrobial: Joi.boolean(),
    from: DATE,
    to: DATE,
    ...LIST_PAGE,
  }),
};

export const vetListSchema = {
  querystring: Joi.object({ status: Joi.string().valid(...RX_STATUSES), ...LIST_PAGE }),
};

export const warningsSchema = {
  querystring: Joi.object({ type: Joi.string().valid(...RX_WARNING_TYPES), ...LIST_PAGE }),
};

export const outsideUploadSchema = {
  body: Joi.object({
    farmId: ID.required(),
    flockId: ID,
    files: Joi.array().items(RECEIPT).min(1).max(5).unique().required(),
    note: Joi.string().trim().max(1000),
  }),
};

export const outsideFarmerListSchema = {
  querystring: Joi.object({ farmId: ID.required(), ...LIST_PAGE }),
};

export const outsideStaffListSchema = {
  querystring: Joi.object({
    status: Joi.string().valid(...OUTSIDE_RX_STATUSES),
    reviewerVetId: ID,
    ...LIST_PAGE,
  }),
};

export const outsideVetListSchema = {
  querystring: Joi.object({
    status: Joi.string().valid('UNDER_REVIEW', 'COUNTERSIGNED', 'REJECTED'),
    ...LIST_PAGE,
  }),
};

export const assignSchema = { ...idParams, body: Joi.object({ reviewerVetId: ID.required() }) };

export const countersignSchema = {
  ...idParams,
  body: DRAFT.fork(['farmId'], (s) => s.forbidden()).keys({ acknowledgements: ACKS }),
};

export const tokenSchema = {
  params: Joi.object({ token: Joi.string().max(120).required() }),
};

export const idSchema = idParams;
