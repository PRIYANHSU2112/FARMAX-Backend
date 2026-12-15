import Joi from 'joi';

import { ID, REASON, VERSION } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';
import { LEVELS, MAX_PRINT_CODES, RELABEL_REASONS } from './labels.rules.js';

/** Creates take an `Idempotency-Key` (handheld retries are safe). */
export const IDEMPOTENCY = Joi.object({
  'idempotency-key': Joi.string().trim().min(8).max(64).required(),
}).unknown(true);

const DATE = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const CODE = Joi.string().trim().min(3).max(64);
const LEVEL = Joi.string().valid(...LEVELS);
const FORMAT = Joi.string().valid('PDF', 'ZPL');
/** D-78 C20: copies of every label in the print file. */
const COPIES = Joi.number().integer().min(1).max(5).default(1);
const SIZE = Joi.object({ widthMm: Joi.number().min(20).max(150).required(), heightMm: Joi.number().min(10).max(150).required() });
const LEVELS_BODY = Joi.array()
  .items(Joi.object({ level: LEVEL.required(), qtyPerParent: Joi.number().integer().min(1).max(10_000).allow(null) }))
  .min(1)
  .max(4);
const idParam = { params: Joi.object({ id: ID.required() }) };
const receiptParam = { params: Joi.object({ receiptId: ID.required() }) };
const codeParam = { params: Joi.object({ code: CODE.required() }) };

export const queueQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('PENDING', 'IN_PROGRESS', 'COMPLETED').default('PENDING'),
    q: Joi.string().trim().min(2).max(20),
    cnNo: Joi.string().trim().min(2).max(20),
    variantId: ID,
    vendorId: ID,
    from: DATE,
    to: DATE,
    grnNo: Joi.string().trim().min(3).max(20),
    level: LEVEL,
    cursor: PAGING.cursor,
    limit: PAGING.limit,
  }),
};
/** D-78 N08 label batch history. */
export const jobsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('GENERATING', 'GENERATED', 'FAILED', 'CANCELLED'),
    variantId: ID,
    from: DATE,
    to: DATE,
    q: Joi.string().trim().min(2).max(20),
    page: PAGING.page.default(1),
    limit: PAGING.limit,
  }).and('from', 'to'),
};
export const kpisQuery = { querystring: Joi.object({ warehouseId: ID }) };
export const consignment = receiptParam;
export const hierarchy = {
  ...receiptParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    lines: Joi.array()
      .items(Joi.object({ lineNo: Joi.number().integer().min(1).required(), levels: LEVELS_BODY.required() }))
      .min(1)
      .max(200)
      .required(),
  }),
};
const jobBody = Joi.object({ receiptId: ID.required(), lineNo: Joi.number().integer().min(1).required(), levels: LEVELS_BODY });
export const preview = { body: jobBody };
export const createJob = { body: jobBody };
export const job = idParam;
export const cancelJob = { ...idParam, body: Joi.object({ reason: REASON.required() }) };
export const listQuery = {
  querystring: Joi.object({
    jobId: ID,
    receiptId: ID,
    cnNo: Joi.string().trim().min(3).max(20),
    level: LEVEL,
    printStatus: Joi.string().valid('NOT_PRINTED', 'PRINTED'),
    scanStatus: Joi.string().valid('NOT_SCANNED', 'VERIFIED', 'INVALID'),
    q: Joi.string().trim().min(2).max(64),
    facets: Joi.boolean().default(false),
    cursor: Joi.string().max(200),
    limit: PAGING.limit,
  }).or('jobId', 'receiptId', 'cnNo'),
};
export const label = codeParam;
export const printCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    labelJobId: ID,
    receiptId: ID,
    codes: Joi.array().items(CODE).min(1).max(MAX_PRINT_CODES),
    level: LEVEL,
    onlyUnsent: Joi.boolean().default(true),
    format: FORMAT,
    printerId: Joi.string().trim().max(64),
    copies: COPIES,
  }).or('labelJobId', 'receiptId', 'codes'),
};
export const printJob = idParam;
export const printFile = {
  ...idParam,
  querystring: Joi.object({ format: Joi.string().valid('pdf', 'zpl'), from: Joi.number().integer().min(0).default(0) }),
};
export const progress = {
  ...idParam,
  body: Joi.object({
    sent: Joi.number().integer().min(0).required(),
    printed: Joi.number().integer().min(0).required(),
    error: Joi.string().trim().max(40).allow(null).description('PAPER_OUT, RIBBON_OUT, OFFLINE, …'),
  }),
};
export const settingsQuery = { querystring: Joi.object({ warehouseId: ID }) };
export const settingsBody = {
  querystring: Joi.object({ warehouseId: ID }),
  body: Joi.object({
    print: Joi.object({
      widthMm: Joi.number().min(20).max(150),
      heightMm: Joi.number().min(10).max(150),
      dpi: Joi.number().valid(203, 300),
      defaultFormat: FORMAT,
      printers: Joi.array()
        .items(Joi.object({ id: Joi.string().trim().max(64).required(), name: Joi.string().trim().max(80).required(), format: FORMAT.required() }))
        .max(20)
        .unique('id'),
      defaultPrinterId: Joi.string().trim().max(64).allow(null),
      // D-78 C19 / D14
      content: Joi.object({ batchExpiry: Joi.boolean(), coldTag: Joi.boolean(), vendorGrnRef: Joi.boolean() }),
      templates: Joi.object({ PALLET: SIZE, CARTON: SIZE, CASE: SIZE, UNIT: SIZE }),
      printAfterGrn: Joi.boolean(),
    }),
    verifyRequired: Joi.boolean(),
  }).or('print', 'verifyRequired'),
};
export const logQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    from: DATE.required(),
    to: DATE.required(),
    reprints: Joi.boolean(),
    labelJobId: ID,
    status: Joi.string().valid('QUEUED', 'PRINTING', 'DONE', 'FAILED', 'CANCELLED'),
    printerId: Joi.string().trim().max(64),
    q: Joi.string().trim().min(2).max(20),
    cursor: Joi.string().max(200),
    page: PAGING.page,
    limit: PAGING.limit,
  }).oxor('cursor', 'page'),
};
export const logKpisQuery = { querystring: Joi.object({ warehouseId: ID, from: DATE.required(), to: DATE.required() }) };
export const logCsvQuery = { querystring: Joi.object({ warehouseId: ID, from: DATE.required(), to: DATE.required() }) };
export const scan = {
  body: Joi.object({ warehouseId: ID.required(), code: CODE.required(), expectedReceiptId: ID }),
};
export const reprintOne = {
  ...codeParam,
  body: Joi.object({ reason: REASON.required(), format: FORMAT, printerId: Joi.string().trim().max(64), copies: COPIES }),
};
export const reprintMany = {
  body: Joi.object({
    codes: Joi.array().items(CODE).min(1).max(MAX_PRINT_CODES).required(),
    reason: REASON.required(),
    format: FORMAT,
    printerId: Joi.string().trim().max(64),
    copies: COPIES,
  }),
};
// D-78 (D4) reprint requests
export const reprintRequestsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED'),
    page: PAGING.page.default(1),
    limit: PAGING.limit,
  }),
};
export const reprintRequest = idParam;
export const reprintApprove = { ...idParam, body: Joi.object({ note: Joi.string().trim().max(300).allow(null, '') }).default({}) };
export const reprintReject = { ...idParam, body: Joi.object({ note: REASON.required() }) };
export const history = codeParam;
export const relabel = {
  ...codeParam,
  body: Joi.object({
    reasonCode: Joi.string().valid(...RELABEL_REASONS).required(),
    remarks: REASON.required(),
    format: FORMAT,
    printerId: Joi.string().trim().max(64),
  }),
};
export const mapsQuery = {
  querystring: Joi.object({
    status: Joi.string().valid('ACTIVE', 'RETIRED'),
    q: Joi.string().trim().min(2).max(64),
    variantId: ID,
    cursor: PAGING.cursor,
    limit: PAGING.limit,
  }),
};
export const mapCreate = {
  body: Joi.object({
    vendorBarcode: Joi.string().trim().min(4).max(64).pattern(/^[\x21-\x7e]+$/).required(),
    variantId: ID.required(),
    vendorId: ID.allow(null),
    note: Joi.string().trim().max(300).allow(null, ''),
  }),
};
export const mapUpdate = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    variantId: ID,
    vendorId: ID.allow(null),
    note: Joi.string().trim().max(300).allow(null, ''),
  }).or('variantId', 'vendorId', 'note'),
};
export const mapRetire = { ...idParam, body: Joi.object({ expectedVersion: VERSION.required(), reason: REASON.required() }) };
export const resolveQuery = { querystring: Joi.object({ code: Joi.string().trim().min(3).max(120).required() }) };
