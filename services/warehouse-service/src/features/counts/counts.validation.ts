import Joi from 'joi';

import { ID, REASON, VERSION } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';
import { ABC_CLASSES, COUNT_STATUSES, COUNT_TYPES, FREQUENCIES, MAX_BINS } from './counts.rules.js';

/** Create / submit take an `Idempotency-Key` (handheld retries are safe). */
const IDEMPOTENCY = Joi.object({ 'idempotency-key': Joi.string().trim().min(8).max(64).required() }).unknown(true);
const DATE = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const QTY = Joi.number().integer().min(0).max(10_000_000);
const REMARKS = Joi.string().trim().max(500);
const idParam = { params: Joi.object({ id: ID.required() }) };
const STATUS = Joi.string()
  .pattern(new RegExp(`^(${COUNT_STATUSES.join('|')})(,(${COUNT_STATUSES.join('|')}))*$`))
  .description('One status or a comma list; default = every open status');
const BIN_IDS = Joi.array().items(ID).min(1).max(MAX_BINS).unique();

export const list = {
  querystring: Joi.object({
    warehouseId: ID,
    status: STATUS,
    abcClass: Joi.string().valid(...ABC_CLASSES),
    q: Joi.string().trim().min(2).max(40),
    from: DATE,
    to: DATE,
    zoneId: ID.description('Counts scoped to this zone'),
    categoryId: ID.description('SKU counts of products under this category'),
    cursor: PAGING.cursor,
    page: PAGING.page,
    limit: PAGING.limit,
  }).oxor('cursor', 'page'),
};
const TEAM = Joi.array().items(ID).min(1).max(20).unique().description('The count team; counterId (or the first id) leads');
export const pause = { ...idParam, body: Joi.object({ reason: REASON.required() }) };
export const productHistory = {
  params: Joi.object({ variantId: ID.required() }),
  querystring: Joi.object({ warehouseId: ID, limit: Joi.number().integer().min(1).max(100).default(20) }),
};
export const whQuery = { querystring: Joi.object({ warehouseId: ID }) };

export const create = {
  headers: IDEMPOTENCY,
  body: Joi.object({
    warehouseId: ID.required(),
    countType: Joi.string()
      .valid(...COUNT_TYPES)
      .required(),
    scope: Joi.object({
      binIds: BIN_IDS,
      rackId: ID,
      zoneId: ID,
      variantId: ID,
      abcClass: Joi.string().valid(...ABC_CLASSES),
    })
      .required()
      .when('countType', { is: 'BIN', then: Joi.object({ binIds: BIN_IDS.required() }) })
      .when('countType', { is: 'RACK', then: Joi.object({ rackId: ID.required() }) })
      .when('countType', { is: 'ZONE', then: Joi.object({ zoneId: ID.required() }) })
      .when('countType', { is: 'SKU', then: Joi.object({ variantId: ID.required() }) })
      .when('countType', { is: 'ABC', then: Joi.object({ abcClass: Joi.string().required() }) }),
    counterId: ID,
    counterIds: TEAM,
    blind: Joi.boolean().default(false),
    dueAt: Joi.string().isoDate(),
    remarks: REMARKS,
  }),
};

export const assign = { ...idParam, body: Joi.object({ counterId: ID, counterIds: TEAM, remarks: REMARKS }).or('counterId', 'counterIds') };
export const freezePreview = {
  querystring: Joi.object({
    countId: ID,
    warehouseId: ID,
    binIds: Joi.alternatives(Joi.array().items(ID).max(MAX_BINS), ID),
  }).or('countId', 'warehouseId'),
};
export const freeze = { ...idParam, body: Joi.object({ remarks: REMARKS }).default({}) };
export const unfreeze = { ...idParam, body: Joi.object({ remarks: REASON.required() }) };
export const cancel = { ...idParam, body: Joi.object({ reason: REASON.required() }) };
export const byId = idParam;

export const progress = {
  ...idParam,
  body: Joi.object({
    lines: Joi.array()
      .items(Joi.object({ lineId: ID.required(), countedQty: QTY.required() }))
      .min(1)
      .max(5000)
      .required(),
  }),
};

export const submit = {
  ...idParam,
  headers: IDEMPOTENCY,
  body: Joi.object({
    lines: Joi.array()
      .items(
        Joi.object({
          lineId: ID,
          binCode: Joi.string().trim().min(1).max(24),
          code: Joi.string().trim().min(2).max(80),
          countedQty: QTY.required(),
        })
          .xor('lineId', 'binCode')
          .with('binCode', 'code'),
      )
      .max(5000)
      .default([]),
    unexpected: Joi.array()
      .items(Joi.object({ binId: ID.required(), code: Joi.string().trim().min(2).max(80).required(), qty: QTY.min(1).required() }))
      .max(500)
      .default([]),
    remarks: REMARKS,
  }),
};

export const recount = {
  ...idParam,
  body: Joi.object({ lineIds: Joi.array().items(ID).min(1).max(5000).unique(), counterId: ID.required(), remarks: REMARKS }),
};
export const submitRecount = {
  params: Joi.object({ id: ID.required(), rcId: ID.required() }),
  body: Joi.object({
    lines: Joi.array()
      .items(Joi.object({ lineId: ID.required(), countedQty: QTY.required() }))
      .min(1)
      .max(5000)
      .required(),
    mediaIds: Joi.array().items(ID).max(10),
    remarks: REMARKS,
  }),
};

export const settings = {
  body: Joi.object({
    freezeUntil: Joi.string().valid('APPROVAL', 'SUBMIT'),
    freezeMaxHours: Joi.number().integer().min(1).max(72),
    maxRecounts: Joi.number().integer().min(0).max(5),
  }).min(1),
};

const SCHEDULE = {
  name: Joi.string().trim().min(2).max(80),
  abcClass: Joi.string()
    .valid(...ABC_CLASSES)
    .allow(null),
  zoneId: ID.allow(null),
  frequency: Joi.string().valid(...FREQUENCIES),
  nextCountAt: Joi.string().isoDate(),
  blind: Joi.boolean(),
  counterId: ID.allow(null),
  active: Joi.boolean(),
};
export const schedules = { querystring: Joi.object({ warehouseId: ID, month: Joi.string().pattern(/^\d{4}-\d{2}$/) }) };
export const createSchedule = {
  body: Joi.object({
    warehouseId: ID.required(),
    ...SCHEDULE,
    name: SCHEDULE.name.required(),
    frequency: SCHEDULE.frequency.required(),
    nextCountAt: SCHEDULE.nextCountAt.required(),
    blind: SCHEDULE.blind.default(false),
    active: SCHEDULE.active.default(true),
  }),
};
export const updateSchedule = { ...idParam, body: Joi.object({ expectedVersion: VERSION.required(), ...SCHEDULE }).min(2) };
