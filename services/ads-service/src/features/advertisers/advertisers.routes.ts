import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, adminWrite } from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { staffActorOf as staffOf } from '../audit/index.js';
import { ADVERTISER_DOCS } from './advertisers.docs.js';
import type {
  AdvertiserListQuery,
  CreateAdvertiserInput,
  UpdateAdvertiserInput,
} from './advertisers.types.js';
import {
  createAdvertiserSchema,
  getAdvertiserSchema,
  listAdvertisersSchema,
  updateAdvertiserSchema,
} from './advertisers.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('advertisersService');

/** Mounted at `/admin/ads/advertisers` (gateway: `/v1/admin/ads/advertisers`). Staff. */
export const advertisersRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: AdvertiserListQuery }>(
    '/',
    {
      schema: { ...listAdvertisersSchema, ...routeDocs(ADVERTISER_DOCS.list) },
      preHandler: admin('ads.view'),
    },
    async (req) => paginated(await svc(req).list(req.query)),
  );

  app.get<{ Params: { id: string } }>(
    '/:id',
    {
      schema: { ...getAdvertiserSchema, ...routeDocs(ADVERTISER_DOCS.get) },
      preHandler: admin('ads.view'),
    },
    async (req) => ok(await svc(req).get(req.params.id)),
  );

  app.post<{ Body: CreateAdvertiserInput }>(
    '/',
    {
      schema: { ...createAdvertiserSchema, ...routeDocs(ADVERTISER_DOCS.create) },
      preHandler: adminWrite('ads.configure'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'advertiser.create', 201, () =>
        svc(req).create(staffOf(req), req.body),
      ),
  );

  app.patch<{ Params: { id: string }; Body: UpdateAdvertiserInput }>(
    '/:id',
    {
      schema: { ...updateAdvertiserSchema, ...routeDocs(ADVERTISER_DOCS.update) },
      preHandler: adminWrite('ads.configure'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'advertiser.update', 200, () =>
        svc(req).update(staffOf(req), req.params.id, req.body),
      ),
  );
};
