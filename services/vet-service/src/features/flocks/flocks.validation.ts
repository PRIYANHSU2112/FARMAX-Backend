import Joi from 'joi';

import { DATE, ID, PAGE, REASON, idParams } from '../../middleware/http.js';
import {
  ADJUSTMENT_TYPES,
  BIRD_TYPES,
  CLOSE_STATUSES,
  FLOCK_STATUSES,
  SHED_HOUSINGS,
  SHED_STATUSES,
} from './flocks.types.js';

const farmParams = { params: Joi.object({ farmId: ID.required() }) };

const NAME = Joi.string().trim().min(1).max(60);
const CAPACITY = Joi.number().integer().min(1).max(5_000_000).allow(null);
const BIRDS = Joi.number().integer().min(1).max(5_000_000);
const WEIGHT = Joi.number().greater(0).max(20).precision(3).allow(null);
const BREED = Joi.string().trim().max(60).allow(null);
const CORRECTABLE = ADJUSTMENT_TYPES.filter((t) => t !== 'CORRECTION');

export const listShedsSchema = {
  ...farmParams,
  querystring: Joi.object({ status: Joi.string().valid(...SHED_STATUSES) }),
};

export const createShedSchema = {
  ...farmParams,
  body: Joi.object({
    name: NAME.required(),
    housing: Joi.string().valid(...SHED_HOUSINGS),
    capacity: CAPACITY,
  }),
};

export const updateShedSchema = {
  ...idParams,
  body: Joi.object({
    name: NAME,
    housing: Joi.string().valid(...SHED_HOUSINGS),
    capacity: CAPACITY,
    status: Joi.string().valid('ACTIVE', 'INACTIVE'),
  }).min(1),
};

export const shedIdSchema = idParams;

export const listFlocksSchema = {
  ...farmParams,
  querystring: Joi.object({ status: Joi.string().valid(...FLOCK_STATUSES) }),
};

export const placeFlockSchema = {
  ...idParams,
  body: Joi.object({
    birdType: Joi.string()
      .valid(...BIRD_TYPES)
      .required(),
    breed: BREED,
    placedOn: DATE.required(),
    ageAtPlacementDays: Joi.number().integer().min(0).max(1500).default(0),
    initialStrength: BIRDS.required(),
    avgWeightKg: WEIGHT,
    weighedOn: DATE.allow(null),
  }),
};

export const flockIdSchema = idParams;

export const updateFlockSchema = {
  ...idParams,
  body: Joi.object({ breed: BREED, avgWeightKg: WEIGHT, weighedOn: DATE.allow(null) }).min(1),
};

export const closeFlockSchema = {
  ...idParams,
  body: Joi.object({
    status: Joi.string()
      .valid(...CLOSE_STATUSES)
      .required(),
    reason: REASON,
  }),
};

/**
 * Losses / transfers carry a positive `count` (MORTALITY may be 0 = "no deaths today").
 * A CORRECTION carries a signed `delta` ≠ 0, the type it corrects and a reason.
 */
export const adjustSchema = {
  ...idParams,
  body: Joi.object({
    type: Joi.string()
      .valid(...ADJUSTMENT_TYPES)
      .required(),
    effectiveDate: DATE.required(),
    count: Joi.any().when('type', {
      switch: [
        { is: 'MORTALITY', then: Joi.number().integer().min(0).max(5_000_000).required() },
        { is: 'CORRECTION', then: Joi.forbidden() },
      ],
      otherwise: BIRDS.required(),
    }),
    delta: Joi.any().when('type', {
      is: 'CORRECTION',
      then: Joi.number().integer().min(-5_000_000).max(5_000_000).invalid(0).required(),
      otherwise: Joi.forbidden(),
    }),
    correctsType: Joi.any().when('type', {
      is: 'CORRECTION',
      then: Joi.string()
        .valid(...CORRECTABLE)
        .required(),
      otherwise: Joi.forbidden(),
    }),
    correctsAdjustmentId: Joi.any().when('type', {
      is: 'CORRECTION',
      then: ID,
      otherwise: Joi.forbidden(),
    }),
    reason: Joi.any().when('type', {
      is: 'CORRECTION',
      then: REASON.required(),
      otherwise: REASON,
    }),
  }),
};

export const listAdjustmentsSchema = { ...idParams, querystring: Joi.object(PAGE) };

export const productionSchema = {
  params: Joi.object({ id: ID.required(), date: DATE.required() }),
  body: Joi.object({
    eggsCollected: Joi.number().integer().min(0).max(10_000_000).required(),
  }),
};

export const trendSchema = {
  ...idParams,
  querystring: Joi.object({ days: Joi.number().integer().min(1).max(30).default(7) }),
};
