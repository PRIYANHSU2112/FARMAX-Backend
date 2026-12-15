import Joi from 'joi';
import { ID, REASON, VERSION } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';

const DATE = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .messages({ 'string.pattern.base': 'must be a date YYYY-MM-DD' });
const MONTH = Joi.string()
  .pattern(/^\d{4}-(0[1-9]|1[0-2])$/)
  .messages({ 'string.pattern.base': 'must be a month YYYY-MM' });
const QTY = Joi.number().integer().min(1).max(1_000_000);
const NOTE = Joi.string().trim().max(500).allow(null, '');
/** ₹ excl. GST, 2 decimals (D-74 PO prices; PROCUREMENT only). */
const PRICE = Joi.number().min(0).max(100_000_000).precision(2).allow(null);
const LINES = Joi.array()
  .items(Joi.object({ variantId: ID.required(), requestedQty: QTY.required(), unitPrice: PRICE }))
  .min(1)
  .max(200);
const TYPE = Joi.string().valid('PROCUREMENT', 'TRANSFER');
const PRIORITY = Joi.string().valid('LOW', 'NORMAL', 'HIGH', 'URGENT');
export const REQUEST_STATUSES = [
  'DRAFT',
  'PENDING_APPROVAL',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
  'IN_TRANSIT',
  'PARTIALLY_RECEIVED',
  'RECEIVED',
  'CLOSED',
] as const;

export const kpisQuery = { querystring: Joi.object({ warehouseId: ID, month: MONTH }) };
export const idParam = { params: Joi.object({ id: ID.required() }) };
export const closeSchema = { ...idParam, body: Joi.object({ reason: REASON.required() }) };

export const prefillQuery = {
  querystring: Joi.object({
    warehouseId: ID.required(),
    variantIds: Joi.string()
      .pattern(/^[0-9a-fA-F-]{36}(,[0-9a-fA-F-]{36}){0,99}$/)
      .required()
      .messages({ 'string.pattern.base': 'comma-separated SKU ids (max 100)' }),
    vendorId: ID.description('D-74: adds lastPrice (last PO rate of this vendor per SKU)'),
  }),
};

export const createSchema = {
  body: Joi.object({
    type: TYPE.required(),
    destWarehouseId: ID.required(),
    sourceWarehouseId: ID.allow(null).when('type', {
      is: 'TRANSFER',
      then: Joi.required(),
      otherwise: Joi.forbidden(),
    }),
    vendorId: ID.allow(null).when('type', {
      is: 'PROCUREMENT',
      then: Joi.required(),
      otherwise: Joi.forbidden(),
    }),
    requiredBy: DATE.required(),
    priority: PRIORITY.default('NORMAL'),
    periodMonth: MONTH,
    notes: NOTE,
    lines: LINES.required(),
  }),
};

export const updateSchema = {
  ...idParam,
  body: Joi.object({
    type: TYPE,
    sourceWarehouseId: ID.allow(null),
    vendorId: ID.allow(null),
    requiredBy: DATE,
    priority: PRIORITY,
    notes: NOTE,
    lines: LINES,
    expectedVersion: VERSION.required(),
  }).min(2),
};

export const listQuery = {
  querystring: Joi.object({
    month: MONTH,
    status: Joi.string().valid(...REQUEST_STATUSES),
    type: TYPE,
    warehouseId: ID,
    priority: PRIORITY,
    mine: Joi.boolean().truthy('1').falsy('0').description('Only requests I raised'),
    q: Joi.string().trim().min(2).max(20).description('Request or PO number'),
    ...PAGING,
  }),
};

export const noteSchema = { ...idParam, body: Joi.object({ note: NOTE }).empty(null).default({}) };

export const approveSchema = {
  ...idParam,
  body: Joi.object({
    note: NOTE,
    lines: Joi.array()
      .items(
        Joi.object({
          variantId: ID.required(),
          approvedQty: Joi.number().integer().min(0).max(1_000_000).required(),
          unitPrice: PRICE,
        }),
      )
      .max(200),
  })
    .empty(null)
    .default({}),
};

export const rejectSchema = { ...idParam, body: Joi.object({ note: REASON.required() }) };

export const dispatchSchema = {
  ...idParam,
  body: Joi.object({
    etaAt: Joi.date().iso(),
    lines: Joi.array()
      .items(
        Joi.object({
          variantId: ID.required(),
          qty: Joi.number().integer().min(0).max(1_000_000).required(),
        }),
      )
      .max(200),
  })
    .empty(null)
    .default({}),
};

export const transfersQuery = {
  querystring: Joi.object({
    status: Joi.string().valid(
      'PICKING',
      'READY',
      'IN_TRANSIT',
      'PARTIALLY_RECEIVED',
      'RECEIVED',
      'COMPLETED',
      'CANCELLED',
    ),
    warehouseId: ID,
    direction: Joi.string().valid('in', 'out'),
    type: Joi.string().valid('REFILL', 'MANUAL', 'RULE', 'ENGINE'),
    sourceWarehouseId: ID,
    destWarehouseId: ID,
    q: Joi.string().trim().max(20),
    from: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/),
    to: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/),
    cursor: Joi.string().max(400),
    limit: PAGING.limit,
  }),
};

const TAG = Joi.string().trim().min(3).max(40).allow(null);

/** D-67 Phase 7: boxes of a dispatched transfer (before the truck leaves). */
export const packSchema = {
  ...idParam,
  body: Joi.object({
    packages: Joi.array()
      .items(
        Joi.object({
          packageType: Joi.string()
            .valid('BAG', 'BOX', 'PALLET', 'DRUM', 'CAN', 'CASK', 'TANK')
            .required(),
          shipperTag: TAG,
          loggerSerial: TAG,
          sealNo: TAG,
          coolantCount: Joi.number().integer().min(0).max(50),
          tempMinC: Joi.number().min(-40).max(40).allow(null),
          tempMaxC: Joi.number().min(-40).max(60).allow(null),
        }),
      )
      .min(1)
      .max(200)
      .required(),
  }),
};

export const receiveSchema = {
  ...idParam,
  body: Joi.object({
    lines: Joi.array()
      .items(
        Joi.object({
          lineNo: Joi.number().integer().min(1).required(),
          receivedQty: Joi.number().integer().min(0).max(1_000_000).required(),
          damagedQty: Joi.number().integer().min(0).max(1_000_000).default(0),
          binId: ID.allow(null),
        }),
      )
      .max(200)
      .unique('lineNo')
      .default([]),
    notes: NOTE,
    close: Joi.boolean().default(false),
    liableParty: Joi.string().valid('CARRIER', 'SOURCE', 'DESTINATION').default('CARRIER'),
  }),
};

// ── D-79 P6 internal (vendor-service, service token) ──

export const fromSourceSchema = {
  params: Joi.object({
    sourceRef: Joi.string()
      .pattern(/^vq:[0-9a-f-]{36}$/)
      .required(),
  }),
  body: Joi.object({
    vendorId: ID.required(),
    destWarehouseId: ID.required(),
    requiredBy: DATE.required(),
    notes: NOTE,
    createdBy: ID.required(),
    lines: LINES.required(),
  }),
};
export const vendorPosQuery = {
  querystring: Joi.object({
    vendorId: ID.required(),
    status: Joi.string().valid(...REQUEST_STATUSES),
    limit: Joi.number().integer().min(1).max(100).default(20),
    cursor: ID,
  }),
};
export const vendorPoQuery = {
  ...idParam,
  querystring: Joi.object({ vendorId: ID.required() }),
};
