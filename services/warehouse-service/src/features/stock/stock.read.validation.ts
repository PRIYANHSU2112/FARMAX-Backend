import Joi from 'joi';
import { ID } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';
import { OWNER_FILTERS, STOCK_STATUSES } from './stock.rules.js';

const DATE = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const FRESH = Joi.boolean().truthy('1').falsy('0').default(false);
const Q = Joi.string().trim().min(1).max(80);

export const whQuery = { querystring: Joi.object({ warehouseId: ID, fresh: FRESH }) };

const NUMBERED = { page: PAGING.page.default(1), limit: PAGING.limit };
export const batchListQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    zoneId: ID,
    q: Q,
    manufacturer: Q,
    expiry: Joi.string()
      .valid('EXPIRED', '30', '60', '90', '180')
      .description('EXPIRED, or expiring within N days'),
    coaStatus: Joi.string().valid('VALID', 'PENDING', 'EXPIRED', 'NONE', 'REJECTED'),
    ...NUMBERED,
  }),
};
export const rulesQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    q: Q,
    state: Joi.string().valid('REFILL_NEEDED', 'WITHIN_LIMITS'),
    ...NUMBERED,
  }),
};
export const mismatchQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('PENDING', 'RECOUNT_REQUESTED'),
    categoryId: ID,
    ...NUMBERED,
  }),
};

export const reconciliationQuery = {
  querystring: Joi.object({ warehouseId: ID, date: DATE, fresh: FRESH }),
};
export const unpostedQuery = {
  querystring: Joi.object({ warehouseId: ID, cursor: PAGING.cursor, limit: PAGING.limit }),
};

export const byCategoryQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    top: Joi.number().integer().min(1).max(12).default(4),
    groupBy: Joi.string().valid('category', 'brand').default('category'),
    level: Joi.string().valid('root', 'sub').default('root').description('Category grouping depth'),
    fresh: FRESH,
  }),
};

export const matrixQuery = {
  querystring: Joi.object({
    groupBy: Joi.string().valid('category', 'brandCategory').default('category'),
    fresh: FRESH,
  }),
};

/** Bucket edges in days, ascending, e.g. "30,60,90" (≤ 6 edges). */
const BUCKETS = Joi.string().pattern(/^\d{1,3}(,\d{1,3}){0,5}$/);
export const ageingQuery = {
  querystring: Joi.object({ warehouseId: ID, buckets: BUCKETS.default('30,90'), fresh: FRESH }),
};
export const ownershipAgeingQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    owner: Joi.string()
      .valid(...OWNER_FILTERS)
      .default('SOR'),
    buckets: BUCKETS.default('30,60,90'),
    fresh: FRESH,
  }),
};
export const ownershipVendorsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    owner: Joi.string()
      .valid(...OWNER_FILTERS)
      .default('SOR'),
    q: Q,
    cursor: PAGING.cursor,
    limit: PAGING.limit,
  }),
};
export const slowMovingQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    days: Joi.number().integer().min(7).max(365).default(60),
    limit: Joi.number().integer().min(1).max(100).default(10),
  }),
};

export const freshQuery = { querystring: Joi.object({ fresh: FRESH }) };

export const productsQuery = {
  querystring: Joi.object({
    q: Q,
    categoryId: ID,
    brandId: ID,
    vendorId: ID,
    warehouseId: ID,
    stockState: Joi.string().valid('ok', 'low', 'out'),
    tab: Joi.string().valid('in', 'low', 'out').description('03.49 tabs; wins over stockState'),
    sort: Joi.string().valid('name', 'available', 'onHand').default('name'),
    velocityClass: Joi.string().valid('FAST', 'MODERATE', 'SLOW', 'DEAD'),
    ownerType: Joi.string().valid(...OWNER_FILTERS),
    ...PAGING,
  }),
};

export const recordsQuery = {
  querystring: Joi.object({
    q: Q,
    brandId: ID,
    categoryId: ID,
    vendorId: ID,
    zoneId: ID,
    velocityClass: Joi.string().valid('FAST', 'MODERATE', 'SLOW', 'DEAD'),
    batchNo: Joi.string().trim().max(40),
    binCode: Joi.string().trim().max(24),
    expiry: Joi.string().valid('expired', '30d', '90d', 'later', 'unknown'),
    status: Joi.string().valid(...STOCK_STATUSES),
    minAvailable: Joi.number().integer().min(0),
    maxAvailable: Joi.number().integer().min(0),
    dateType: Joi.string().valid('receipt', 'expiry', 'mfg').default('receipt'),
    from: DATE,
    to: DATE,
    warehouseId: ID,
    ownerType: Joi.string().valid(...OWNER_FILTERS),
    sort: Joi.string().valid('expiry', 'available', 'onHand', 'received').default('expiry'),
    ...PAGING,
  }),
};

export const filterOptionsQuery = {
  querystring: Joi.object({
    field: Joi.string().valid('brand', 'category', 'vendor', 'batch', 'bin').required(),
    q: Q,
    warehouseId: ID,
  }),
};

export const variantParams = { params: Joi.object({ variantId: ID.required() }) };
export const variantWhQuery = { ...variantParams, querystring: Joi.object({ warehouseId: ID }) };
export const variantPagedQuery = {
  ...variantParams,
  querystring: Joi.object({ warehouseId: ID, ...PAGING }),
};
export const variantUnitsQuery = {
  ...variantParams,
  querystring: Joi.object({
    warehouseId: ID,
    batchId: ID,
    status: Joi.string().valid(...STOCK_STATUSES),
    ...PAGING,
  }),
};

export const batchParams = { params: Joi.object({ batchId: ID.required() }) };
export const batchWhQuery = { ...batchParams, querystring: Joi.object({ warehouseId: ID }) };
export const batchUnitsQuery = {
  ...batchParams,
  querystring: Joi.object({
    warehouseId: ID,
    binId: ID,
    status: Joi.string().valid(...STOCK_STATUSES),
    ...PAGING,
  }),
};
export const batchMovesQuery = {
  ...batchParams,
  querystring: Joi.object({ warehouseId: ID, ...PAGING }),
};

export const qrParams = { params: Joi.object({ qrCode: Joi.string().trim().max(64).required() }) };

export const movementsQuery = {
  querystring: Joi.object({
    type: Joi.string().valid(
      'RECEIPT',
      'OPENING',
      'QC_RELEASE',
      'QC_HOLD',
      'ALLOCATE',
      'DEALLOCATE',
      'PICK',
      'PACK',
      'ISSUE',
      'TRANSFER_OUT',
      'TRANSFER_IN',
      'RETURN',
      'RESTOCK',
      'ADJUSTMENT',
      'DAMAGE',
      'QUARANTINE',
      'EXPIRE',
      'WRITE_OFF',
      'BIN_MOVE',
      'OWNER_FIX',
      'RELABEL',
      'ROLLBACK_REPLAY',
      'STATUS_CHANGE',
    ),
    warehouseId: ID,
    variantId: ID,
    batchId: ID,
    binId: ID,
    zoneId: ID,
    actorId: ID,
    direction: Joi.string()
      .valid('in', 'out')
      .description('in = units entered the warehouse, out = units left it'),
    refNo: Joi.string().trim().max(40),
    from: DATE,
    to: DATE,
    ...PAGING,
  }),
};
export const movementKpisQuery = {
  querystring: movementsQuery.querystring
    .fork(['from', 'to'], (s) => s.required())
    .fork(['cursor', 'page', 'limit'], (s) => s.forbidden()),
};

export const idParam = { params: Joi.object({ id: ID.required() }) };

export const ownershipQuery = {
  querystring: Joi.object({
    model: Joi.string().valid(...OWNER_FILTERS),
    vendorId: ID,
    q: Q,
    warehouseId: ID,
    ...PAGING,
  }),
};

export const alertsQuery = {
  querystring: Joi.object({
    type: Joi.string().valid('all', 'low', 'out').default('all'),
    warehouseId: ID,
    q: Q,
    ...PAGING,
  }),
};

export const planQuery = {
  querystring: Joi.object({
    month: Joi.string().pattern(/^\d{4}-\d{2}$/),
    warehouseId: ID,
    vendorId: ID,
    brandId: ID,
    q: Q,
    ...PAGING,
  }),
};

export const planItemQuery = {
  querystring: Joi.object({ variantId: ID.required(), warehouseId: ID.required() }),
};
