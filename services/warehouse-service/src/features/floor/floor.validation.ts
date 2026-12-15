import Joi from 'joi';

import { ID, REASON, VERSION } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';
import {
  APPROVAL_TYPES,
  BIN_EXCEPTION_TYPES,
  MANUAL_REASONS,
  OVERRIDE_REASONS,
  PRIORITIES,
  STRATEGY_TYPES,
  TASK_STATUSES,
} from './floor.rules.js';

/** Creates / confirms take an `Idempotency-Key` (handheld retries are safe). */
export const IDEMPOTENCY = Joi.object({
  'idempotency-key': Joi.string().trim().min(8).max(64).required(),
}).unknown(true);

const DATE = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const CODE = Joi.string().trim().min(2).max(80);
const BIN_CODE = Joi.string().trim().min(1).max(24);
const STATUS = Joi.string()
  .pattern(new RegExp(`^(OPEN_ALL|(${TASK_STATUSES.join('|')})(,(${TASK_STATUSES.join('|')}))*)$`))
  .description('One status, a comma list, or OPEN_ALL (every open state)');
const METHOD = Joi.string().valid('SCAN', 'MANUAL').default('SCAN');
const MANUAL_REASON = Joi.string()
  .valid(...MANUAL_REASONS)
  .when('method', { is: 'MANUAL', then: Joi.required() });
const idParam = { params: Joi.object({ id: ID.required() }) };
const binParam = { params: Joi.object({ binId: ID.required() }) };
const whParam = { params: Joi.object({ id: ID.required() }) };
const page = { cursor: PAGING.cursor, limit: PAGING.limit };

// ── put-away ──

export const taskList = {
  querystring: Joi.object({
    warehouseId: ID,
    status: STATUS,
    storageClass: Joi.string().valid('AMB', 'AMB_CTL', 'CC_REF', 'CC_FRZ', 'HAZ'),
    receiptId: ID,
    batchNo: Joi.string().trim().min(2).max(40),
    assigneeId: ID,
    receiptDate: DATE.description('Tasks created on this IST day'),
    q: Joi.string().trim().min(2).max(20).description('Task or CN number prefix'),
    grnNo: Joi.string().trim().min(3).max(20),
    ...page,
    page: PAGING.page,
  }).oxor('cursor', 'page'),
};
export const summaryQuery = { querystring: Joi.object({ warehouseId: ID }) };
export const taskId = idParam;
export const createPutaway = {
  body: Joi.object({ receiptId: ID.required(), lineNo: Joi.number().integer().min(1).required() }),
};
export const assign = {
  ...idParam,
  body: Joi.object({
    assigneeId: ID,
    priority: Joi.string().valid(...PRIORITIES),
    dueAt: Joi.date().iso().raw().allow(null).description('Expected completion (ISO time)'),
    note: Joi.string().trim().max(500).allow(null, ''),
    expectedVersion: VERSION.required(),
  })
    .or('assigneeId', 'priority', 'dueAt', 'note')
    .messages({ 'object.missing': 'give assigneeId, priority, dueAt or note' }),
};
export const cancel = { ...idParam, body: Joi.object({ reason: REASON.required() }) };
export const scan = {
  ...idParam,
  body: Joi.object({ code: CODE.required(), method: METHOD, reasonCode: MANUAL_REASON }),
};
export const binsQuery = {
  ...idParam,
  querystring: Joi.object({ limit: Joi.number().integer().min(1).max(25).default(10) }),
};
export const allocate = { ...idParam, body: Joi.object({ binId: ID.required() }) };
export const requestApproval = {
  ...idParam,
  body: Joi.object({
    type: Joi.string()
      .valid(...APPROVAL_TYPES)
      .required(),
    binId: ID.required(),
    reasonCode: Joi.string()
      .valid(...OVERRIDE_REASONS)
      .required(),
    note: Joi.string().trim().max(500).when('reasonCode', { is: 'OTHER', then: Joi.required() }),
  }),
};
export const approvalList = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'),
    ...page,
  }),
};
export const approvalId = idParam;
export const decide = { ...idParam, body: Joi.object({ note: Joi.string().trim().max(500) }) };
export const reject = { ...idParam, body: Joi.object({ note: REASON.required() }) };
export const verifyBin = {
  ...idParam,
  body: Joi.object({ binCode: BIN_CODE.required(), method: METHOD, reasonCode: MANUAL_REASON }),
};
export const confirm = {
  ...idParam,
  headers: IDEMPOTENCY,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    confirmedChecks: Joi.boolean().valid(true).required(),
  }),
};

// ── strategy ──

export const strategyQuery = { querystring: Joi.object({ warehouseId: ID.required() }) };
export const strategySetup = whParam;
export const strategyPut = {
  ...whParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    rules: Joi.array()
      .items(
        Joi.object({
          type: Joi.string()
            .valid(...STRATEGY_TYPES)
            .required(),
          priority: Joi.number().integer().min(1).max(STRATEGY_TYPES.length).required(),
          enabled: Joi.boolean().required(),
          params: Joi.object().max(10),
        }),
      )
      .length(STRATEGY_TYPES.length)
      .required(),
  }),
};

// ── replenishment / bin transfer ──

export const moveList = { querystring: Joi.object({ warehouseId: ID, status: STATUS, ...page }) };
export const createReplenish = {
  headers: IDEMPOTENCY,
  body: Joi.object({
    warehouseId: ID.required(),
    destBinId: ID.required(),
    variantId: ID,
    sourceBinId: ID,
    qty: Joi.number().integer().min(1).max(1_000_000),
  }),
};
export const createTransfer = {
  headers: IDEMPOTENCY,
  body: Joi.object({
    warehouseId: ID.required(),
    sourceBinId: ID.required(),
    destBinId: ID.required(),
    batchId: ID,
    qty: Joi.number().integer().min(1).max(1_000_000),
    lines: Joi.array()
      .items(Joi.object({ batchId: ID.required(), qty: Joi.number().integer().min(1).max(1_000_000).required() }))
      .min(1)
      .max(20)
      .unique('batchId'),
    remarks: Joi.string().trim().max(500),
  })
    .xor('batchId', 'lines')
    .and('batchId', 'qty')
    .oxor('qty', 'lines'),
};
export const btList = {
  querystring: Joi.object({
    warehouseId: ID,
    status: STATUS,
    from: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/),
    to: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/),
    ...page,
    page: PAGING.page,
  }).oxor('cursor', 'page'),
};
export const scanSource = {
  ...idParam,
  body: Joi.object({
    binCode: BIN_CODE.required(),
    codes: Joi.array().items(CODE).max(1000).unique(),
  }),
};
export const scanDest = { ...idParam, body: Joi.object({ binCode: BIN_CODE.required() }) };
export const complete = {
  ...idParam,
  headers: IDEMPOTENCY,
  body: Joi.object({ qty: Joi.number().integer().min(1).max(1_000_000) }),
};

// ── storage screens ──

export const myQuery = { querystring: Joi.object({ warehouseId: ID }) };
export const gridQuery = {
  querystring: Joi.object({
    warehouseId: ID.required(),
    zoneId: ID,
    purpose: Joi.string().valid('STORAGE', 'QUARANTINE'),
    q: Joi.string().trim().min(2).max(40).description('Bin code, SKU or batch number'),
    fresh: Joi.boolean().default(false),
  }),
};
export const binId = binParam;
export const binHistory = {
  ...binParam,
  querystring: Joi.object({ from: DATE.required(), to: DATE.required(), ...PAGING }),
};
export const capacityPatch = {
  ...binParam,
  body: Joi.object({
    maxUnits: Joi.number().integer().min(1).max(10_000_000).allow(null),
    maxWeightKg: Joi.number().positive().max(10_000_000).precision(2),
    volumeM3: Joi.number().positive().max(1_000_000).precision(3),
    expectedVersion: VERSION.required(),
  }).or('maxUnits', 'maxWeightKg', 'volumeM3'),
};
export const binException = {
  ...binParam,
  body: Joi.object({
    type: Joi.string()
      .valid(...BIN_EXCEPTION_TYPES)
      .required(),
    note: REASON.required(),
    mediaIds: Joi.array().items(ID).max(10).unique(),
  }),
};
