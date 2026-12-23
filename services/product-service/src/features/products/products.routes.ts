import { ADMIN_PRODUCTS_TAG, PRODUCT_DOCS } from './products.docs.js';
import { AUTH_ADMIN } from '../../docs/shared.js';
import { approvalSlaDocs } from '@farmx/common/metrics';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { type FeedQuery, feedPage, feedPosition, feedQuery } from '@farmx/common/feeds';
import { splitIds } from '@farmx/common/lookup';
import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, rateLimit } from '../../middleware/guards.js';
import { idParams, reasonQuery } from '../../middleware/http.js';
import type { BrandCardsQuery } from './products.controller.js';
import type { SearchDocsQuery } from './products.search.repository.js';
import type { StatusAction } from './products.status.js';
import { TRANSITIONS } from './products.status.js';
import type {
  AdminListQuery,
  CreateProductInput,
  MediaInput,
  PublicListQuery,
  SetPriceInput,
  UpdateMediaInput,
  UpdateProductInput,
  UpdateVariantInput,
  VariantInput,
  VariantListQuery,
} from './products.types.js';
import {
  addMediaSchema,
  addVariantSchema,
  adminListSchema,
  createSchema,
  deleteMediaSchema,
  deleteVariantSchema,
  filtersSchema,
  flagsSchema,
  historySchema,
  publicListSchema,
  referenceBlockSchema,
  referenceParamsSchema,
  searchDocsSchema,
  setPriceSchema,
  slugOrIdSchema,
  statusSchema,
  updateMediaSchema,
  updateSchema,
  updateVariantSchema,
  brandCardsSchema,
  productIdsSchema,
  variantActionSchema,
  variantIdParamsSchema,
  clinicalCatalogSchema,
  variantIdsSchema,
  variantListSchema,
} from './products.validation.js';

const c = (request: FastifyRequest) => request.diScope.resolve('productsController');

interface Id {
  id: string;
}
interface Reason {
  reason: string;
}

/** Mounted at `/catalog/products` (gateway `/v1/catalog/products`). Public storefront reads. */
export const productsRoutes: FastifyPluginAsync = async (app) => {
  const limit = rateLimit('product-read', 120, 60);

  app.get<{ Querystring: PublicListQuery }>(
    '/',
    { schema: { ...publicListSchema, ...routeDocs(PRODUCT_DOCS.publicList) }, preHandler: limit },
    (req, reply) => c(req).publicList(req, reply),
  );
  // Static segment before `/:slugOrId`.
  app.get<{ Querystring: { categoryId?: string } }>(
    '/filters',
    { schema: { ...filtersSchema, ...routeDocs(PRODUCT_DOCS.filters) }, preHandler: limit },
    (req, reply) => c(req).filters(req, reply),
  );
  app.get<{ Params: { slugOrId: string } }>(
    '/:slugOrId',
    { schema: { ...slugOrIdSchema, ...routeDocs(PRODUCT_DOCS.publicDetail) }, preHandler: limit },
    (req, reply) => c(req).publicDetail(req, reply),
  );
  app.get<{ Params: { slugOrId: string } }>(
    '/:slugOrId/alternatives',
    { schema: { ...slugOrIdSchema, ...routeDocs(PRODUCT_DOCS.alternatives) }, preHandler: limit },
    (req, reply) => c(req).alternatives(req, reply),
  );
};

/** Mounted at `/admin/catalog/products` (gateway `/v1/admin/catalog/products`). */
export const productsAdminRoutes: FastifyPluginAsync = async (app) => {
  const manage = admin('catalogue.manage');

  app.get<{ Querystring: StatsRange }>(
    '/sla',
    {
      schema: {
        querystring: statsQuery(),
        ...routeDocs(
          approvalSlaDocs({
            tag: ADMIN_PRODUCTS_TAG,
            queue: 'products to publish',
            permission: 'catalogue.manage',
            auth: AUTH_ADMIN,
            rule: 'Entry = a product is submitted for review; decision = approved, or sent back. SLA one working day.',
          }),
        ),
      },
      preHandler: manage,
    },
    async (req) => ok(await req.diScope.resolve('productsService').reviewSla(req.query)),
  );
  app.get('/stats', { schema: routeDocs(PRODUCT_DOCS.stats), preHandler: manage }, (req) =>
    c(req).stats(),
  );
  app.get<{ Querystring: VariantListQuery }>(
    '/variants',
    {
      schema: { ...variantListSchema, ...routeDocs(PRODUCT_DOCS.variants) },
      preValidation: splitIds,
      preHandler: manage,
    },
    (req) => c(req).variants(req),
  );

  app.get<{ Querystring: AdminListQuery }>(
    '/',
    { schema: { ...adminListSchema, ...routeDocs(PRODUCT_DOCS.list) }, preHandler: manage },
    (req) => c(req).list(req),
  );
  app.get<{ Params: Id }>(
    '/:id',
    { schema: { ...idParams, ...routeDocs(PRODUCT_DOCS.get) }, preHandler: manage },
    (req, reply) => c(req).get(req, reply),
  );
  app.get<{ Params: Id; Querystring: { cursor?: string; limit: number } }>(
    '/:id/history',
    { schema: { ...historySchema, ...routeDocs(PRODUCT_DOCS.history) }, preHandler: manage },
    (req) => c(req).history(req),
  );
  app.get<{ Params: Id }>(
    '/:id/compliance',
    { schema: { ...idParams, ...routeDocs(PRODUCT_DOCS.compliance) }, preHandler: manage },
    (req) => c(req).compliance(req),
  );
  app.post<{ Body: CreateProductInput }>(
    '/',
    { schema: { ...createSchema, ...routeDocs(PRODUCT_DOCS.create) }, preHandler: manage },
    (req, reply) => c(req).create(req, reply),
  );
  app.patch<{ Params: Id; Body: UpdateProductInput }>(
    '/:id',
    { schema: { ...updateSchema, ...routeDocs(PRODUCT_DOCS.update) }, preHandler: manage },
    (req, reply) => c(req).update(req, reply),
  );
  app.patch<{ Params: Id; Body: { isActive?: boolean; isFeatured?: boolean } & Reason }>(
    '/:id/flags',
    { schema: { ...flagsSchema, ...routeDocs(PRODUCT_DOCS.flags) }, preHandler: manage },
    (req, reply) => c(req).flags(req, reply),
  );
  // Lifecycle: one route per action, each with its own permission (publish actions are sensitive).
  for (const action of Object.keys(TRANSITIONS) as StatusAction[]) {
    app.post<{ Params: Id; Body: Reason }>(
      `/:id/${action}`,
      {
        schema: { ...statusSchema, ...routeDocs(PRODUCT_DOCS[action]) },
        preHandler: admin(TRANSITIONS[action].permission),
      },
      (req, reply) => c(req).status(action)(req, reply),
    );
  }
  app.delete<{ Params: Id; Querystring: Reason }>(
    '/:id',
    {
      schema: { ...idParams, ...reasonQuery, ...routeDocs(PRODUCT_DOCS.remove) },
      preHandler: manage,
    },
    (req, reply) => c(req).remove(req, reply),
  );

  // Variants
  app.post<{ Params: Id; Body: VariantInput & Reason }>(
    '/:id/variants',
    { schema: { ...addVariantSchema, ...routeDocs(PRODUCT_DOCS.addVariant) }, preHandler: manage },
    (req, reply) => c(req).addVariant(req, reply),
  );
  app.patch<{ Params: Id & { variantId: string }; Body: UpdateVariantInput }>(
    '/:id/variants/:variantId',
    {
      schema: { ...updateVariantSchema, ...routeDocs(PRODUCT_DOCS.updateVariant) },
      preHandler: manage,
    },
    (req, reply) => c(req).updateVariant(req, reply),
  );
  // Changes what customers pay, so it needs the sensitive pricing permission (D-83).
  app.post<{ Params: Id & { variantId: string }; Body: SetPriceInput }>(
    '/:id/variants/:variantId/price',
    {
      schema: { ...setPriceSchema, ...routeDocs(PRODUCT_DOCS.setVariantPrice) },
      preHandler: admin('pricing.approve'),
    },
    (req, reply) => c(req).setVariantPrice(req, reply),
  );
  app.post<{ Params: Id & { variantId: string }; Body: Reason }>(
    '/:id/variants/:variantId/default',
    {
      schema: { ...variantActionSchema, ...routeDocs(PRODUCT_DOCS.setDefaultVariant) },
      preHandler: manage,
    },
    (req, reply) => c(req).setDefaultVariant(req, reply),
  );
  app.delete<{
    Params: Id & { variantId: string };
    Querystring: Reason & { newDefaultVariantId?: string };
  }>(
    '/:id/variants/:variantId',
    {
      schema: { ...deleteVariantSchema, ...routeDocs(PRODUCT_DOCS.removeVariant) },
      preHandler: manage,
    },
    (req, reply) => c(req).removeVariant(req, reply),
  );

  // Media
  app.post<{ Params: Id; Body: MediaInput }>(
    '/:id/media',
    { schema: { ...addMediaSchema, ...routeDocs(PRODUCT_DOCS.addMedia) }, preHandler: manage },
    (req, reply) => c(req).addMedia(req, reply),
  );
  app.patch<{ Params: Id & { mediaId: string }; Body: UpdateMediaInput }>(
    '/:id/media/:mediaId',
    {
      schema: { ...updateMediaSchema, ...routeDocs(PRODUCT_DOCS.updateMedia) },
      preHandler: manage,
    },
    (req) => c(req).updateMedia(req),
  );
  app.delete<{ Params: Id & { mediaId: string }; Querystring: Reason }>(
    '/:id/media/:mediaId',
    {
      schema: { ...deleteMediaSchema, ...routeDocs(PRODUCT_DOCS.removeMedia) },
      preHandler: manage,
    },
    (req, reply) => c(req).removeMedia(req, reply),
  );
};

/**
 * Mounted at `/internal/products` (never routed by the gateway, D-27; not in Swagger).
 * Disabled when INTERNAL_SERVICE_TOKEN is unset.
 */
export const productsInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const guard = [internalAuth(token)];

  app.post<{ Body: { refType: 'CATEGORY' | 'BRAND'; refId: string } }>(
    '/reference-blocks',
    { schema: { hide: true, ...referenceBlockSchema }, preHandler: guard },
    (req, reply) => c(req).block(req, reply),
  );
  app.delete<{ Params: { refType: 'CATEGORY' | 'BRAND'; refId: string } }>(
    '/reference-blocks/:refType/:refId',
    { schema: { hide: true, ...referenceParamsSchema }, preHandler: guard },
    (req, reply) => c(req).unblock(req, reply),
  );
  app.get<{ Querystring: { ids: string | string[] } }>(
    '/variants',
    { schema: { hide: true, ...variantIdsSchema }, preHandler: guard },
    (req) => c(req).variantFacts(req),
  );
  // D-81 vet app medicine list (vet-service caches it).
  app.get<{ Querystring: { cursor?: string; limit: number } }>(
    '/clinical/catalog',
    { schema: { hide: true, ...clinicalCatalogSchema }, preHandler: guard },
    (req) => c(req).clinicalCatalog(req),
  );
  // D-63 vet-service: same actives + form (other packs of the product, other makers).
  app.get<{ Params: { id: string } }>(
    '/clinical/:id/equivalents',
    { schema: { hide: true, ...variantIdParamsSchema }, preHandler: guard },
    (req) => c(req).equivalents(req),
  );
  // D-63 vet-service prescriptions: actives, withdrawal, antimicrobial, form, routes, species.
  app.get<{ Querystring: { ids: string | string[] } }>(
    '/clinical',
    { schema: { hide: true, ...variantIdsSchema }, preHandler: guard },
    (req) => c(req).clinicalFacts(req),
  );
  app.get<{ Querystring: BrandCardsQuery }>(
    '/brand-cards',
    { schema: { hide: true, ...brandCardsSchema }, preHandler: guard },
    (req) => c(req).brandCards(req),
  );
  app.get<{ Querystring: { ids: string | string[] } }>(
    '/cards',
    { schema: { hide: true, ...productIdsSchema }, preHandler: guard },
    (req) => c(req).internalCards(req),
  );
  // D-84 accounting-service: HSN, GST rate and unit code of every variant, in change order.
  app.get<{ Querystring: FeedQuery }>(
    '/accounting',
    { schema: { hide: true, querystring: feedQuery }, preHandler: guard, logLevel: 'warn' },
    async (req) =>
      ok(
        feedPage(
          await req.diScope
            .resolve('productsRepository')
            .accounting(feedPosition(req.query.after), req.query.limit),
        ),
      ),
  );
  // D-66 search-service hydration: products / diseases in one REPEATABLE READ snapshot.
  app.get<{ Querystring: SearchDocsQuery }>(
    '/search-docs',
    { schema: { hide: true, ...searchDocsSchema }, preHandler: guard },
    async (req) => ok(await req.diScope.resolve('productsSearchRepository').page(req.query)),
  );
};
