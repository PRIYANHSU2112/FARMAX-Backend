import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { docOf, id } from '../../docs/shared.js';
import { admin } from '../../middleware/guards.js';
import { ID, LIMIT, SEARCH } from '../../middleware/http.js';

const STATES = ['OVERDUE', 'RETURN_NOW', 'DUE_SOON', 'OK'] as const;
interface Filter {
  vendorId?: string;
  warehouseId?: string;
  q?: string;
  state?: (typeof STATES)[number];
}

/** Vendor-owned units of one batch in one bin, as warehouse-service keeps them. */
export interface ConsignmentLot {
  id: string;
  vendorId: string;
  vendorName: string;
  warehouseId: string;
  warehouseName: string;
  variantId: string;
  sku: string | null;
  productName: string | null;
  batchNo: string;
  expiryDate: string | null;
  binCode: string | null;
  units: number;
  undecided: number;
  challanDate: string | null;
  returnBy: string | null;
  dueOn: string | null;
  daysLeft: number | null;
  state: (typeof STATES)[number];
}
export interface ConsignmentTotals {
  units: number;
  vendors: number;
  undecided: number;
  dueSoon: number;
  returnNow: number;
  overdue: number;
}

const FILTER = {
  vendorId: ID,
  warehouseId: ID,
  q: SEARCH.description('batch number, SKU or product name'),
  state: Joi.string()
    .valid(...STATES)
    .description(
      'OVERDUE = past six months · RETURN_NOW = 10 days or less · DUE_SOON = 30 days or less',
    ),
};
const V = {
  list: {
    querystring: Joi.object({ ...FILTER, cursor: Joi.string().max(200), limit: LIMIT }),
  },
  totals: { querystring: Joi.object(FILTER) },
};
const day = Joi.string().allow(null).example('2026-12-01');
const NOTE =
  'Read-only, live from the warehouses. Quantities only: vendor stock is never in the ledger. The six months count from the vendor’s challan.';
const D = {
  list: docOf(
    'Consignment register: vendor stock per batch and bin',
    `${NOTE} The lots nearest to their return date come first.`,
    'accounting.view',
    Joi.object({
      id,
      vendorId: id,
      vendorName: Joi.string(),
      warehouseId: id,
      warehouseName: Joi.string(),
      variantId: id,
      sku: Joi.string().allow(null),
      productName: Joi.string().allow(null),
      batchNo: Joi.string(),
      expiryDate: day,
      binCode: Joi.string().allow(null),
      units: Joi.number().description('units in our hands that belong to the vendor'),
      undecided: Joi.number().description('units back from customers, not decided yet'),
      challanDate: day,
      returnBy: day.description('last day to send them back in time'),
      dueOn: day.description('six months are over; null = no limit'),
      daysLeft: Joi.number().allow(null).description('negative = overdue'),
      state: Joi.string().valid(...STATES),
    }).meta({ className: 'AccountingConsignmentLot' }),
    { paginated: true },
  ),
  totals: docOf(
    'Consignment register: totals',
    `${NOTE} Same filters as the list; every number except \`vendors\` is a number of units.`,
    'accounting.view',
    Joi.object({
      units: Joi.number(),
      vendors: Joi.number(),
      undecided: Joi.number(),
      dueSoon: Joi.number(),
      returnNow: Joi.number(),
      overdue: Joi.number(),
    }).meta({ className: 'AccountingConsignmentTotals' }),
  ),
};

const PATH = '/internal/wms/accounting/consignment';
const queryOf = (q: object) =>
  new URLSearchParams(
    Object.entries(q).map(([k, v]): [string, string] => [k, String(v)]),
  ).toString();

export const consignmentRoutes: FastifyPluginAsync = async (app) => {
  const preHandler = admin('accounting.view');
  app.get<{ Querystring: Filter & { cursor?: string; limit: number } }>(
    '/consignment',
    { schema: { ...V.list, ...routeDocs(D.list) }, preHandler },
    async (req) => {
      const page = await req.diScope.cradle.upstreams.get<{
        items: ConsignmentLot[];
        nextCursor: string | null;
      }>('warehouse', `${PATH}?${queryOf(req.query)}`);
      return paginated({ ...page, limit: req.query.limit });
    },
  );
  app.get<{ Querystring: Filter }>(
    '/consignment/totals',
    { schema: { ...V.totals, ...routeDocs(D.totals) }, preHandler },
    async (req) =>
      ok(
        await req.diScope.cradle.upstreams.get<ConsignmentTotals>(
          'warehouse',
          `${PATH}/totals?${queryOf(req.query)}`,
        ),
      ),
  );
};
