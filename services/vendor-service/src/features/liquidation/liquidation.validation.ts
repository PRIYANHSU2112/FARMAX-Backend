import Joi from 'joi';

import { DAY, EXPECTED_VERSION, ID, NOTE, PAGE, REASON } from '../../middleware/http.js';

const TOOLS = ['FLASH_SALE', 'COMBO', 'BXGY', 'TERRITORY_EVENT', 'YEAR_END'] as const;
const STATES = ['PENDING_APPROVAL', 'SCHEDULED', 'LIVE', 'PAUSED', 'REJECTED', 'ENDED'] as const;
const STORED = ['PENDING_APPROVAL', 'APPROVED', 'PAUSED', 'REJECTED', 'ENDED'] as const;
/** `<batchId>:<warehouseId>` as the batch list returns it. */
const LOT = Joi.string()
  .pattern(/^[0-9a-f-]{36}:[0-9a-f-]{36}$/i)
  .messages({ 'string.pattern.base': 'must be a batchId from the flagged batch list' });
const PCT = Joi.number().min(1).max(90).precision(2);
const DISTRICT = Joi.string().trim().min(2).max(60);
/** Offset cursor of a computed list (the `nextCursor` returned). */
const OFFSET_PAGE = { cursor: Joi.string().pattern(/^\d{1,5}$/), limit: PAGE.limit };
const DECIDE = { body: Joi.object({ reason: REASON.allow(null), expectedVersion: EXPECTED_VERSION }) };
const REJECT = { body: Joi.object({ reason: REASON.required(), expectedVersion: EXPECTED_VERSION }) };
const idOnly = { params: Joi.object({ id: ID.required() }) };
const lotParams = { params: Joi.object({ id: LOT.required() }) };

export const V = {
  batches: {
    querystring: Joi.object({
      ...OFFSET_PAGE,
      tool: Joi.string().valid(...TOOLS, 'DAY_180'),
      tier: Joi.number().integer().valid(0, 1, 2, 3),
      q: Joi.string().trim().max(60),
      locked: Joi.string().valid('NONE'),
      nextTierWithinDays: Joi.number().integer().min(1).max(30),
    }),
  },
  ladder: {
    body: Joi.object({
      categories: Joi.array()
        .items(
          Joi.object({
            category: ID.required(),
            tiers: Joi.array()
              .items(Joi.object({ tier: Joi.number().integer().valid(1, 2, 3).required(), daysToExpiry: Joi.number().integer().min(1).max(365).required(), discountPct: PCT.required() }))
              .length(3)
              .required(),
          }),
        )
        .min(1)
        .max(50)
        .unique('category')
        .required(),
      note: NOTE,
    }),
  },
  programmes: { querystring: Joi.object({ ...PAGE, state: Joi.string().valid(...STATES), tool: Joi.string().valid(...TOOLS) }) },
  programme: idOnly,
  pause: { ...idOnly, body: Joi.object({}).allow(null) },
  simulate: {
    body: Joi.object({
      tool: Joi.string().valid('FLASH_SALE', 'COMBO', 'BXGY').required(),
      batchId: LOT,
      discountPct: PCT,
      buy: Joi.number().integer().min(1).max(20),
      free: Joi.number().integer().min(1).max(20),
      items: Joi.array()
        .items(Joi.object({ batchId: LOT, sku: Joi.string().trim().max(60), qty: Joi.number().integer().min(1).max(20).default(1) }).xor('batchId', 'sku'))
        .length(2),
      comboPrice: Joi.number().greater(0).max(10_000_000).precision(2),
    })
      .when(Joi.object({ tool: 'FLASH_SALE' }).unknown(), { then: Joi.object({ batchId: LOT.required(), discountPct: PCT.required() }) })
      .when(Joi.object({ tool: 'BXGY' }).unknown(), { then: Joi.object({ batchId: LOT.required(), buy: Joi.required(), free: Joi.required() }) })
      .when(Joi.object({ tool: 'COMBO' }).unknown(), { then: Joi.object({ items: Joi.required(), comboPrice: Joi.required() }) }),
  },
  flash: {
    body: Joi.object({ batchId: LOT.required(), discountPct: PCT.required(), from: DAY.required(), to: DAY.required(), territory: DISTRICT, note: NOTE }),
  },
  combo: {
    body: Joi.object({
      suggestionId: Joi.string().max(120),
      items: Joi.array()
        .items(Joi.object({ batchId: LOT, sku: Joi.string().trim().max(60), qty: Joi.number().integer().min(1).max(20).default(1) }).xor('batchId', 'sku'))
        .length(2)
        .required(),
      comboPrice: Joi.number().greater(0).max(10_000_000).precision(2).required(),
      from: DAY,
      to: DAY,
      note: NOTE,
    }),
  },
  bxgy: {
    body: Joi.object({
      batchId: LOT.required(),
      buy: Joi.number().integer().min(1).max(20).required(),
      free: Joi.number().integer().min(1).max(20).required(),
      perFarmCap: Joi.number().integer().min(1).max(1_000).allow(null),
      from: DAY,
      to: DAY,
      note: NOTE,
    }),
  },
  pool: { body: Joi.object({ districts: Joi.array().items(DISTRICT).min(1).max(20).unique().required() }) },
  territory: {
    body: Joi.object({ districts: Joi.array().items(DISTRICT).min(1).max(20).unique().required(), from: DAY.required(), to: DAY.required(), promoteP6: Joi.boolean().default(false), note: NOTE }),
  },
  yearEnd: {
    body: Joi.object({
      periodId: Joi.string()
        .pattern(/^(CAL|FY)-\d{4}$/)
        .required(),
      skus: Joi.array()
        .items(Joi.object({ sku: Joi.string().trim().max(60).required(), discountPct: PCT.required() }))
        .min(1)
        .max(50)
        .unique('sku')
        .required(),
      note: NOTE,
    }),
  },
  day180: { querystring: Joi.object(OFFSET_PAGE) },
  day180One: lotParams,
  day180Decide: {
    ...lotParams,
    body: Joi.object({ choice: Joi.string().valid('RETURN', 'EXTEND', 'DESTROY').required(), extendDays: Joi.number().integer().min(7).max(90), note: NOTE }),
  },
  report: { querystring: Joi.object({ from: DAY.required(), to: DAY.required() }) },

  // staff
  changes: { querystring: Joi.object({ ...PAGE, status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN'), vendorId: ID }) },
  change: idOnly,
  approve: { ...idOnly, ...DECIDE },
  reject: { ...idOnly, ...REJECT },
  queue: { querystring: Joi.object({ ...PAGE, state: Joi.string().valid(...STORED), vendorId: ID, tool: Joi.string().valid(...TOOLS) }) },
  decisions: { querystring: Joi.object({ ...PAGE, status: Joi.string().valid('SUBMITTED', 'APPROVED', 'EXECUTED', 'REJECTED'), vendorId: ID }) },
  execute: {
    ...idOnly,
    body: Joi.object({
      documentNo: Joi.string()
        .trim()
        .min(3)
        .max(60)
        .pattern(/^[A-Za-z0-9/_-]+$/)
        .required()
        .description('RTV number or destruction certificate number'),
      reason: REASON.allow(null),
      expectedVersion: EXPECTED_VERSION,
    }),
  },
  internalLadders: { params: Joi.object({ vendorId: ID.required() }) },
};
