import { paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import type { Upstreams } from '../../adapters/upstreams.js';
import { at, docOf, id, paise } from '../../docs/shared.js';
import { admin } from '../../middleware/guards.js';
import { PAGE, SEARCH } from '../../middleware/http.js';
import { omit, pageOf } from '../../shared/helpers.js';
import type { ItemQuery } from './items.repository.js';

interface Pair {
  vendorId: string;
  vendorName: string;
  variantId: string;
  qty: number;
}
interface Term {
  basis: string;
  ratePaise: number | null;
  commissionBps: number | null;
}

interface VendorRate {
  vendorId: string;
  vendorName: string;
  inStock: number;
  basis: string | null;
  ratePaise: number | null;
  commissionBps: number | null;
}

/** The vendors of these products with the rate in force; null when a service is down (shown as such). */
const ratesOf = async (upstreams: Upstreams, variantIds: readonly string[]) => {
  if (variantIds.length === 0) return new Map<string, VendorRate[]>();
  try {
    const pairs = await upstreams.get<Pair[]>(
      'warehouse',
      `/internal/wms/accounting/vendor-skus?ids=${variantIds.join(',')}`,
    );
    const terms = await upstreams.post<{ term: Term | null }[]>(
      'vendor',
      '/internal/settlements/terms/of',
      {
        pairs: pairs.slice(0, 500).map(({ vendorId, variantId }) => ({ vendorId, variantId })),
      },
    );
    const by = new Map<string, VendorRate[]>();
    pairs.slice(0, 500).forEach((p, n) => {
      const t = terms[n]?.term ?? null;
      const list = by.get(p.variantId) ?? [];
      list.push({
        vendorId: p.vendorId,
        vendorName: p.vendorName,
        inStock: p.qty,
        basis: t?.basis ?? null,
        ratePaise: t?.ratePaise ?? null,
        commissionBps: t?.commissionBps ?? null,
      });
      by.set(p.variantId, list);
    });
    return by;
  } catch {
    return null;
  }
};

const listSchema = {
  querystring: Joi.object({
    ...PAGE,
    q: SEARCH,
    hsn: Joi.string().pattern(/^\d{2,8}$/),
    missingUnit: Joi.boolean(),
  }),
};
const D = docOf(
  'List products with their tax facts and vendor rates',
  'Read-only: HSN, GST rate and unit code come from the catalogue, vendor rates from Settlements. `missingUnit=true` = products without a GST unit code (GSTR-1 table 12 needs one). `rates` is null when the vendor or warehouse service is down.',
  'accounting.view',
  Joi.object({
    id: id.description('variant id'),
    sku: Joi.string(),
    name: Joi.string(),
    hsn: Joi.string(),
    gstRateBp: Joi.number().description('basis points: 500 = 5 %'),
    uqc: Joi.string().allow(null),
    updatedAt: at,
    rates: Joi.array()
      .items(
        Joi.object({
          vendorId: id,
          vendorName: Joi.string(),
          inStock: Joi.number(),
          basis: Joi.string().allow(null).description('RATE · COMMISSION; null = no rate yet'),
          ratePaise: paise.allow(null),
          commissionBps: Joi.number().allow(null),
        }),
      )
      .allow(null),
  }).meta({ className: 'AccountingItem' }),
  { paginated: true },
);

export const itemsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: ItemQuery }>(
    '/items',
    { schema: { ...listSchema, ...routeDocs(D) }, preHandler: admin('accounting.view') },
    async (req) => {
      const { itemsRepository, upstreams } = req.diScope.cradle;
      const rows = await itemsRepository.list(req.query);
      const page = pageOf(
        rows.map((r) => ({ id: r.variantId, ...omit(r, 'variantId', 'active') })),
        req.query.limit,
      );
      const rates = await ratesOf(
        upstreams,
        page.items.map((i) => i.id),
      );
      return paginated({
        ...page,
        items: page.items.map((i) => ({
          ...i,
          rates: rates === null ? null : (rates.get(i.id) ?? []),
        })),
      });
    },
  );
};
