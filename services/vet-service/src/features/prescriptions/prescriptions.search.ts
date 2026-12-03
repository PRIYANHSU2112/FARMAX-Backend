import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import { defineModule } from '@farmx/common/server';
import type { PrescriptionSearchDocV1, SearchDocsPage } from '@farmx/infra/search';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import type { RxSearchDocsQuery } from './prescriptions.search.repository.js';

const ID = Joi.string().guid({ version: ['uuidv7', 'uuidv4'] });

const searchDocsSchema = {
  querystring: Joi.object({
    kind: Joi.string().valid('prescription').required(),
    ids: Joi.array().items(ID.required()).single().min(1).max(100),
    after: ID,
    limit: Joi.number().integer().min(1).max(200).default(200),
  }).oxor('ids', 'after'),
};

/**
 * `/internal/vet/search-docs` (D-66 search-service hydration; service token in onRequest; never
 * routed by the gateway; not in Swagger). Deleted = missing or never issued (DRAFT); every issued
 * status stays. The issuing vet's login comes from the vets feature (a near-static link).
 */
const routes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.get<{ Querystring: RxSearchDocsQuery }>(
    '/search-docs',
    { schema: { hide: true, ...searchDocsSchema }, onRequest: [internalAuth(token)] },
    async (req) => {
      const { asOf, rows, more } = await req.diScope
        .resolve('prescriptionsSearchRepository')
        .read(req.query);
      const issued = rows.filter(
        (r) => r.status !== 'DRAFT' && r.rxNo !== null && r.issuedAt !== null,
      );
      const vets = await req.diScope.resolve('vetsService').briefs(issued.map((r) => r.vetId));
      const present = new Set(issued.map((r) => r.id));
      const page: SearchDocsPage<PrescriptionSearchDocV1> = {
        asOf,
        docs: issued.map((r) => ({
          id: r.id,
          rxNo: r.rxNo ?? '',
          farmId: r.farmId,
          farmerUserId: r.farmerUserId,
          vetUserId: vets.get(r.vetId)?.userId ?? null,
          issuedAt: r.issuedAt?.toISOString() ?? '',
          validTill: r.validTill?.toISOString().slice(0, 10) ?? null,
          drugs: r.drugs,
        })),
        deleted: (req.query.ids ?? []).filter((id) => !present.has(id)),
        nextAfter: more ? (rows.at(-1)?.id ?? null) : null,
      };
      return ok(page);
    },
  );
};

export const prescriptionsInternalModule = defineModule({
  name: 'prescriptions-internal',
  prefix: '/internal/vet',
  routes,
});
