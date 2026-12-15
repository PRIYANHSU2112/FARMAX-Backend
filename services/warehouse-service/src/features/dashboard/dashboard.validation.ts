import Joi from 'joi';

import { ID } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';
import { ALERT_SEVERITIES, ALERT_STATUSES, ALERT_TYPES } from './dashboard.types.js';

const DATE = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const list = (values: readonly string[]) => Joi.string().pattern(new RegExp(`^(${values.join('|')})(,(${values.join('|')}))*$`));

export const whQuery = { querystring: Joi.object({ warehouseId: ID }) };
export const rangeQuery = { querystring: Joi.object({ warehouseId: ID, from: DATE, to: DATE }) };
export const trendQuery = { querystring: rangeQuery.querystring.keys({ variantId: ID.description('One SKU (from the ledger)') }) };
export const moversQuery = { querystring: Joi.object({ warehouseId: ID, limit: Joi.number().integer().min(1).max(20).default(3) }) };
export const slaTargets = {
  body: Joi.object({
    otifPct: Joi.number().min(1).max(100),
    cycleHours: Joi.number().min(0.5).max(240),
    onTimeDispatchPct: Joi.number().min(1).max(100),
    dockToStockHours: Joi.number().min(0.5).max(240),
  }).min(1),
};

const ALERT_FILTER = {
  warehouseId: ID,
  status: list(ALERT_STATUSES).description('Default OPEN,ACKNOWLEDGED; RESOLVED needs from + to (≤ 92 days)'),
  type: list(ALERT_TYPES),
  severity: Joi.string().valid(...ALERT_SEVERITIES),
  from: DATE,
  to: DATE,
};
export const alertsQuery = { querystring: Joi.object({ ...ALERT_FILTER, cursor: PAGING.cursor, limit: PAGING.limit }) };
export const alertsCsvQuery = { querystring: Joi.object(ALERT_FILTER) };
export const alertId = { params: Joi.object({ id: ID.required() }) };
