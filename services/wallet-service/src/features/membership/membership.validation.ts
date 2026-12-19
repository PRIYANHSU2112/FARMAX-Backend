import Joi from 'joi';

import { ID, PAGE } from '../../middleware/http.js';

const PAISE = Joi.number().integer().min(0).max(1e13);
const REASON = Joi.string().trim().min(3).max(300).required();

const benefit = Joi.object({
  type: Joi.string()
    .valid(
      'PRICE_DISCOUNT_PCT',
      'FREE_FREIGHT',
      'FREE_TELE_CONSULT',
      'LAB_CREDIT',
      'CLEARANCE_EARLY_ACCESS',
      'PRIORITY_FULFILMENT',
      'CUSTOM',
    )
    .required(),
  label: Joi.string().trim().min(2).max(80).required(),
  lapseLabel: Joi.string().trim().max(120).allow(null),
  percentBp: Joi.number().integer().min(1).max(9900).allow(null),
  amountPaise: Joi.number().integer().min(1).max(1e11).allow(null),
  quantity: Joi.number().integer().min(1).max(100).allow(null),
  period: Joi.string().valid('NONE', 'MONTH', 'QUARTER', 'TIER_YEAR').default('NONE'),
  minOrderPaise: Joi.number().integer().min(1).max(1e11).allow(null),
  hoursEarly: Joi.number().integer().min(1).max(720).allow(null),
  // D-80 FREE_FREIGHT only.
  deliveryMode: Joi.string().valid('FREE', 'PERCENT', 'FIXED_FEE').allow(null),
  maxWeightGrams: Joi.number().integer().min(1).max(1e8).allow(null),
  maxDistanceKm: Joi.number().integer().min(1).max(5000).allow(null),
  coldPercentBp: Joi.number().integer().min(0).max(10_000).allow(null),
  afterQuotaPercentBp: Joi.number().integer().min(0).max(9900).allow(null),
})
  // The same rules as the DB CHECK, so a bad benefit is a 422 here, not a 500 there.
  .when(Joi.object({ type: 'PRICE_DISCOUNT_PCT' }).unknown(), {
    then: Joi.object({ percentBp: Joi.number().max(5000).required().invalid(null) }),
  })
  .when(Joi.object({ type: 'FREE_FREIGHT' }).unknown(), {
    then: Joi.object({
      percentBp: Joi.when('deliveryMode', {
        is: 'PERCENT',
        then: Joi.required().invalid(null),
        otherwise: Joi.valid(null),
      }),
      amountPaise: Joi.when('deliveryMode', {
        is: 'FIXED_FEE',
        then: Joi.required().invalid(null),
        otherwise: Joi.valid(null),
      }),
      // "4 a month" needs a period; no quantity = every order.
      period: Joi.when('quantity', {
        is: Joi.number().required(),
        then: Joi.invalid('NONE').required(),
      }),
      afterQuotaPercentBp: Joi.when('quantity', {
        is: Joi.number().required(),
        otherwise: Joi.valid(null),
      }),
    }),
    otherwise: Joi.object({
      deliveryMode: Joi.valid(null),
      maxWeightGrams: Joi.valid(null),
      maxDistanceKm: Joi.valid(null),
      coldPercentBp: Joi.valid(null),
      afterQuotaPercentBp: Joi.valid(null),
    }),
  })
  .when(Joi.object({ type: 'FREE_TELE_CONSULT' }).unknown(), {
    then: Joi.object({
      quantity: Joi.required().invalid(null),
      period: Joi.valid('QUARTER', 'TIER_YEAR').required(),
    }),
  })
  .when(Joi.object({ type: 'LAB_CREDIT' }).unknown(), {
    then: Joi.object({
      amountPaise: Joi.required().invalid(null),
      period: Joi.valid('QUARTER', 'TIER_YEAR').required(),
    }),
  })
  .when(Joi.object({ type: 'CLEARANCE_EARLY_ACCESS' }).unknown(), {
    then: Joi.object({ hoursEarly: Joi.required().invalid(null) }),
  })
  // D-72: text only (the label is the benefit).
  .when(Joi.object({ type: 'CUSTOM' }).unknown(), {
    then: Joi.object({
      percentBp: Joi.valid(null),
      amountPaise: Joi.valid(null),
      quantity: Joi.valid(null),
      period: Joi.valid('NONE'),
      minOrderPaise: Joi.valid(null),
      hoursEarly: Joi.valid(null),
    }),
  });

const tier = Joi.object({
  code: Joi.string()
    .pattern(/^[A-Z][A-Z0-9_]{1,19}$/)
    .required(),
  name: Joi.string().trim().min(2).max(40).required(),
  rank: Joi.number().integer().min(0).max(20).required(),
  thresholdPaise: PAISE.required(),
  // One benefit per type, except CUSTOM (any number, each with its own label).
  benefits: Joi.array()
    .items(benefit)
    .max(10)
    .unique((a: { type: string }, b: { type: string }) => a.type === b.type && a.type !== 'CUSTOM')
    .unique('label')
    .default([]),
});

const rules = {
  validityMonths: Joi.number().integer().min(1).max(36),
  graceDays: Joi.number().integer().min(0).max(365),
  lapseNoticeDays: Joi.number().integer().min(1).max(60),
  note: Joi.string().trim().max(300).allow(null),
  tiers: Joi.array().items(tier).min(2).max(10).unique('code').unique('rank'),
  reason: REASON,
};

export const createProgramSchema = { body: Joi.object(rules) };
export const updateProgramSchema = {
  params: Joi.object({ id: ID.required() }),
  body: Joi.object(rules),
};
export const programsSchema = {
  querystring: Joi.object({ status: Joi.string().valid('DRAFT', 'PUBLISHED', 'DISCARDED') }),
};
export const programIdSchema = { params: Joi.object({ id: ID.required() }) };
export const discardProgramSchema = {
  params: Joi.object({ id: ID.required() }),
  body: Joi.object({ reason: REASON }),
};
export const publishProgramSchema = {
  params: Joi.object({ id: ID.required() }),
  body: Joi.object({ effectiveFrom: Joi.date().iso().raw(), reason: REASON }),
};

export const accountsSchema = {
  querystring: Joi.object({
    tierCode: Joi.string().pattern(/^[A-Z][A-Z0-9_]{1,19}$/),
    status: Joi.string().valid('ACTIVE', 'GRACE', 'CLOSED'),
    ...PAGE,
  }),
};
export const accountSchema = { params: Joi.object({ userId: ID.required() }) };
export const backfillSchema = { body: Joi.object({ reason: REASON }) };

// ── Internal (D-72: order-service, vet-service) ──

const QUANTITY_TYPE = Joi.string().valid('FREE_TELE_CONSULT', 'FREE_FREIGHT').required();
const REF_ID = Joi.string().trim().min(1).max(80).required();

export const memberBenefitsSchema = {
  params: Joi.object({ userId: ID.required() }),
  querystring: Joi.object({ refId: Joi.string().trim().max(80) }),
};
export const consumeBenefitSchema = {
  body: Joi.object({ userId: ID.required(), type: QUANTITY_TYPE, refId: REF_ID }),
};
export const releaseBenefitSchema = { body: Joi.object({ type: QUANTITY_TYPE, refId: REF_ID }) };

export const remindSchema = {
  body: Joi.object({ days: Joi.number().integer().min(1).max(30) }).default({}),
};
