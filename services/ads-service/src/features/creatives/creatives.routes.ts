import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, adminWrite, vendor, vendorOf } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { actorOf } from '../audit/index.js';
import { CREATIVE_DOCS } from './creatives.docs.js';
import type { TermListQuery } from './creatives.repository.js';
import type {
  BrandKitInput,
  CreateCreativeInput,
  RenditionsInput,
  TermInput,
  UpdateCreativeInput,
} from './creatives.service.js';
import {
  brandKitSchema,
  createCreativeSchema,
  createTermSchema,
  creativeIdSchema,
  deleteTermSchema,
  listCreativesSchema,
  listTermsSchema,
  renditionsSchema,
  updateCreativeSchema,
} from './creatives.validation.js';

interface Id {
  Params: { id: string };
}
const svc = (req: FastifyRequest) => req.diScope.resolve('creativesService');
const view = vendor('vendor_ads.view');
const manage = vendor('vendor_ads.manage');

/** Mounted at `/vendor/ads` (gateway `/v1/vendor/ads`): Creative Studio. */
export const creativesVendorRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/creatives/templates',
    { schema: routeDocs(CREATIVE_DOCS.templates), preHandler: view },
    async (req) => ok(svc(req).templates()),
  );
  app.get(
    '/brand-kit',
    { schema: routeDocs(CREATIVE_DOCS.brandKit), preHandler: view },
    async (req) => ok(await svc(req).brandKit(vendorOf(req).advertiserId)),
  );
  app.put<{ Body: BrandKitInput }>(
    '/brand-kit',
    { schema: { ...brandKitSchema, ...routeDocs(CREATIVE_DOCS.setBrandKit) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'brand-kit.set', 200, () =>
        svc(req).setBrandKit(vendorOf(req), req.body),
      ),
  );
  app.get<{ Querystring: { cursor?: string; limit: number } }>(
    '/creatives',
    { schema: { ...listCreativesSchema, ...routeDocs(CREATIVE_DOCS.list) }, preHandler: view },
    async (req) => paginated(await svc(req).list(vendorOf(req).advertiserId, req.query)),
  );
  app.post<{ Body: CreateCreativeInput }>(
    '/creatives',
    { schema: { ...createCreativeSchema, ...routeDocs(CREATIVE_DOCS.create) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'creative.create', 201, () =>
        svc(req).create(vendorOf(req), req.body),
      ),
  );
  app.get<Id>(
    '/creatives/:id',
    { schema: { ...creativeIdSchema, ...routeDocs(CREATIVE_DOCS.get) }, preHandler: view },
    async (req) => ok(await svc(req).get(vendorOf(req).advertiserId, req.params.id)),
  );
  app.put<Id & { Body: UpdateCreativeInput }>(
    '/creatives/:id',
    { schema: { ...updateCreativeSchema, ...routeDocs(CREATIVE_DOCS.update) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'creative.update', 200, () =>
        svc(req).update(vendorOf(req), req.params.id, req.body),
      ),
  );
  app.put<Id & { Body: RenditionsInput }>(
    '/creatives/:id/renditions',
    { schema: { ...renditionsSchema, ...routeDocs(CREATIVE_DOCS.renditions) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'creative.renditions', 200, () =>
        svc(req).setRenditions(vendorOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id>(
    '/creatives/:id/precheck',
    { schema: { ...creativeIdSchema, ...routeDocs(CREATIVE_DOCS.precheck) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'creative.precheck', 200, () =>
        svc(req).runPrecheck(vendorOf(req), req.params.id),
      ),
  );
};

/** Mounted at `/admin/ads/review-terms`: Banned & Claim Words. */
export const reviewTermsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: TermListQuery }>(
    '/',
    {
      schema: { ...listTermsSchema, ...routeDocs(CREATIVE_DOCS.listTerms) },
      preHandler: admin('ads.view'),
    },
    async (req) => paginated(await svc(req).listTerms(req.query)),
  );
  app.post<{ Body: TermInput }>(
    '/',
    {
      schema: { ...createTermSchema, ...routeDocs(CREATIVE_DOCS.createTerm) },
      preHandler: adminWrite('ads.configure'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'review-term.create', 201, () =>
        svc(req).createTerm(actorOf(req), req.body),
      ),
  );
  app.delete<Id & { Body: { reason: string } }>(
    '/:id',
    {
      schema: { ...deleteTermSchema, ...routeDocs(CREATIVE_DOCS.deleteTerm) },
      preHandler: adminWrite('ads.configure'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'review-term.delete', 200, async () => {
        await svc(req).deleteTerm(actorOf(req), req.params.id, req.body.reason);
        return { deleted: true };
      }),
  );
};
