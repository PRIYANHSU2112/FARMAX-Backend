import { statsQuery } from '@farmx/common/stats';
import Joi from 'joi';

import { CODE, DATE, ID, PAGE, REASON, idParams } from '../../middleware/http.js';
import {
  ADMIN_LAB_MOVES,
  LAB_BOOKING_STATUSES,
  LAB_RESULT_TEMPLATES,
  SAMPLE_TYPES,
} from './labs.types.js';

const LIST_PAGE = { ...PAGE, cursor: ID };
const MONEY = Joi.string().pattern(/^\d{1,8}\.\d{2}$/);
const NAME = Joi.string().trim().min(2).max(120);
const TEST_IDS = Joi.array().items(ID).min(1).max(10).unique();

const STEPS = Joi.array()
  .items(
    Joi.object({
      key: Joi.string()
        .valid('PICKUP_SCHEDULED', 'SAMPLE_COLLECTED', 'AT_LAB', 'TESTING', 'RESULT_READY')
        .required(),
      title: Joi.string().trim().min(2).max(60).required(),
      description: Joi.string().trim().max(200).required(),
    }),
  )
  .min(1)
  .max(8)
  .unique('key')
  .allow(null);

const RESULT_CONFIG = Joi.object({
  target: Joi.number().min(0).max(30),
  bands: Joi.array()
    .items(
      Joi.object({ min: Joi.number().required(), label: Joi.string().trim().max(60).required() }),
    )
    .max(10),
  limit: Joi.number().min(0),
  unit: Joi.string().trim().max(20),
  antibiotics: Joi.array().items(Joi.string().trim().max(60)).max(40),
}).allow(null);

// ── farmer ──

export const catalogSchema = {
  querystring: Joi.object({ category: CODE, q: Joi.string().trim().min(2).max(60), ...LIST_PAGE }),
};

export const testIdSchema = idParams;

export const slotsSchema = {
  querystring: Joi.object({
    farmId: ID.required(),
    from: DATE,
    testIds: Joi.string()
      .pattern(/^[0-9a-f-]{36}(,[0-9a-f-]{36}){0,9}$/)
      .description('Comma-separated test ids (slots of their lab)'),
  }),
};

export const bookSchema = {
  body: Joi.object({
    farmId: ID.required(),
    flockId: ID.required(),
    testIds: TEST_IDS.required(),
    pickupSlotId: ID.required(),
    consultationId: ID,
  }),
};

export const myBookingsSchema = {
  querystring: Joi.object({
    farmId: ID.required(),
    category: Joi.string().trim().max(60),
    ...LIST_PAGE,
  }),
};

export const idSchema = idParams;

export const consentSchema = {
  ...idParams,
  body: Joi.object({ decision: Joi.string().valid('APPROVE', 'DECLINE').required() }),
};

// ── doctor ──

export const requestSchema = {
  body: Joi.object({
    consultationId: ID,
    farmId: ID,
    flockId: ID.required(),
    testIds: TEST_IDS.required(),
    pickupSlotId: ID.required(),
    note: Joi.string().trim().max(500),
  }).xor('consultationId', 'farmId'),
};

export const doctorSlotsSchema = { querystring: Joi.object({ farmId: ID.required(), from: DATE }) };

// ── admin ──

export const labSchema = {
  body: Joi.object({
    name: NAME.required(),
    address: Joi.string().trim().min(5).max(300).required(),
    nodeIds: Joi.array().items(ID).max(20).unique(),
  }),
};
export const labPatchSchema = {
  ...idParams,
  body: Joi.object({
    name: NAME,
    address: Joi.string().trim().min(5).max(300),
    nodeIds: Joi.array().items(ID).max(20).unique(),
    active: Joi.boolean(),
  }).min(1),
};

export const categorySchema = {
  body: Joi.object({
    code: CODE.required(),
    name: Joi.string().trim().min(2).max(60).required(),
    sortOrder: Joi.number().integer().min(0).max(999),
  }),
};
export const categoryPatchSchema = {
  ...idParams,
  body: Joi.object({
    name: Joi.string().trim().min(2).max(60),
    sortOrder: Joi.number().integer().min(0).max(999),
    active: Joi.boolean(),
  }).min(1),
};

const TEST_FIELDS = {
  labId: ID,
  categoryId: ID,
  name: NAME,
  sampleType: Joi.string().valid(...SAMPLE_TYPES),
  price: MONEY,
  tatDays: Joi.number().integer().min(0).max(90),
  sampleGuide: Joi.string().trim().min(3).max(300),
  pickupInstructions: Joi.string().trim().max(500).allow(null),
  timelineSteps: STEPS,
  resultTemplate: Joi.string().valid(...LAB_RESULT_TEMPLATES),
  resultConfig: RESULT_CONFIG,
};
export const testSchema = {
  body: Joi.object(TEST_FIELDS).fork(
    [
      'labId',
      'categoryId',
      'name',
      'sampleType',
      'price',
      'tatDays',
      'sampleGuide',
      'resultTemplate',
    ],
    (f) => f.required(),
  ),
};
export const testPatchSchema = {
  ...idParams,
  body: Joi.object({ ...TEST_FIELDS, active: Joi.boolean() }).min(1),
};
export const adminTestsSchema = {
  querystring: Joi.object({
    categoryId: ID,
    labId: ID,
    q: Joi.string().trim().min(2).max(60),
    ...LIST_PAGE,
  }),
};

export const slotSchema = {
  body: Joi.object({
    labId: ID.required(),
    territoryCode: Joi.string().trim().uppercase().max(40).allow(null),
    startsAt: Joi.date().iso().required(),
    endsAt: Joi.date().iso().greater(Joi.ref('startsAt')).required(),
    capacity: Joi.number().integer().min(1).max(500).required(),
  }),
};
export const slotPatchSchema = {
  ...idParams,
  body: Joi.object({
    capacity: Joi.number().integer().min(0).max(500),
    active: Joi.boolean(),
    startsAt: Joi.date().iso(),
    endsAt: Joi.date().iso(),
  }).min(1),
};
export const adminSlotsSchema = {
  querystring: Joi.object({ labId: ID, from: DATE, ...LIST_PAGE }),
};

export const statsSchema = { querystring: statsQuery() };

export const adminBookingsSchema = {
  querystring: Joi.object({
    status: Joi.string().valid(...LAB_BOOKING_STATUSES),
    labId: ID,
    ...LIST_PAGE,
  }),
};

export const moveSchema = {
  ...idParams,
  body: Joi.object({
    to: Joi.string()
      .valid(...ADMIN_LAB_MOVES)
      .required(),
    accessionNo: Joi.string().trim().min(2).max(40),
    reason: REASON,
  }),
};

export const resultSchema = {
  ...idParams,
  body: Joi.object({
    itemId: ID.required(),
    data: Joi.alternatives()
      .try(
        Joi.object({
          titres: Joi.array().items(Joi.number().min(0).max(20)).min(1).max(200).required(),
        }),
        Joi.object({ value: Joi.number().min(0).max(1_000_000).required() }),
        Joi.object({
          rows: Joi.array()
            .items(
              Joi.object({
                antibiotic: Joi.string().trim().min(2).max(60).required(),
                result: Joi.string().valid('S', 'I', 'R').required(),
                mic: Joi.string().trim().max(20),
              }),
            )
            .min(1)
            .max(40)
            .required(),
        }),
        Joi.object({ text: Joi.string().trim().min(1).max(2000).required() }),
      )
      .required(),
    remarks: Joi.string().trim().max(1000),
  }),
};

export const cancelSchema = { ...idParams, body: Joi.object({ reason: REASON.required() }) };

export const repickupSchema = { ...idParams, body: Joi.object({ pickupSlotId: ID.required() }) };
