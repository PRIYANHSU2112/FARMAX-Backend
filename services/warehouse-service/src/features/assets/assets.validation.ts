import Joi from 'joi';

const ID = Joi.string().guid({ version: ['uuidv7', 'uuidv4'] });
const TAG = Joi.string()
  .trim()
  .pattern(/^[A-Za-z0-9][A-Za-z0-9-]{2,39}$/);
const DATE = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);

export const idParams = { params: Joi.object({ id: ID.required() }) };

export const assetsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    kind: Joi.string().valid('SHIPPER', 'LOGGER', 'COOLANT'),
    status: Joi.string().valid(
      'AVAILABLE',
      'PACKED',
      'ISSUED',
      'RETURNED',
      'IN_CLEANING',
      'QUARANTINE',
      'LOST',
      'RETIRED',
    ),
    q: Joi.string().trim().min(2).max(40),
    cursor: ID,
    limit: Joi.number().integer().min(1).max(100).default(20),
  }),
};

export const assetsCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    kind: Joi.string().valid('SHIPPER', 'LOGGER', 'COOLANT').required(),
    tags: Joi.array().items(TAG.required()).min(1).max(100).unique().required(),
    reuseLimit: Joi.number().integer().min(1).max(10_000).allow(null),
    model: Joi.string().trim().max(60).allow(null),
  }),
};

export const assetsTransition = {
  body: Joi.object({
    assetIds: Joi.array().items(ID.required()).min(1).max(100).unique().required(),
    to: Joi.string().valid('IN_CLEANING', 'AVAILABLE', 'QUARANTINE', 'LOST', 'RETIRED').required(),
    reason: Joi.string().trim().min(3).max(300).allow(null),
  }),
};

export const assetsMove = {
  body: Joi.object({
    assetIds: Joi.array().items(ID.required()).min(1).max(100).unique().required(),
    toWarehouseId: ID.required(),
    note: Joi.string().trim().min(3).max(300).required(),
  }),
};

export const calibrationCreate = {
  ...idParams,
  body: Joi.object({
    calibratedAt: DATE.required(),
    validUntil: DATE.required(),
    certificateNo: Joi.string().trim().max(60).allow(null),
    receipt: Joi.string().max(2048).allow(null),
  }),
};
