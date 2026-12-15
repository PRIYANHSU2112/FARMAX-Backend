import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { ADMIN_VENDORS_TAG, AUTH_ADMIN, docOf } from '../../docs/shared.js';
import { adminWrite, callerOf } from '../../middleware/guards.js';
import { ID, REASON } from '../../middleware/http.js';
import { PHONE } from '../profiles/index.js';
import { sagaSchema } from '../sagas/index.js';
import type { InviteInput, LinkInput } from './links.service.js';

const doc = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const report = Joi.object({
  dryRun: Joi.boolean(),
  vendors: Joi.number().integer(),
  created: Joi.number().integer(),
  existing: Joi.number().integer(),
  gstinConflicts: Joi.number().integer(),
  duplicateGstins: Joi.number().integer(),
  advertisers: Joi.number().integer(),
  alreadyLinked: Joi.number().integer(),
  matched: Joi.number().integer(),
  sagasStarted: Joi.number().integer(),
  unlinked: Joi.number().integer(),
  errors: Joi.array().items(Joi.string()),
}).meta({ className: 'VendorBackfillReport' });

const D = {
  link: doc(
    'Link an advertiser to a vendor',
    'Unlinked advertisers queue (`GET /v1/admin/ads/advertisers?linked=false`). CREATE = a new warehouse vendor from the advertiser; PICK = an existing vendor (a GSTIN mismatch needs `gstinMismatchReason`). Starts the ADVERTISER_LINK saga (warehouse → profile → advertiser link → grants move). 409 ALREADY_LINKED, GSTIN_MISMATCH, SAGA_OPEN.',
    'vendors.onboard',
    sagaSchema,
    { status: 201, write: true, requestExample: { advertiserId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e01', mode: 'PICK', vendorId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e02', reason: 'Same company, GSTIN matches' } },
  ),
  invite: doc(
    'Invite a Vendor Admin',
    'Any vendor without portal users (legacy ones too): an INVITE saga creates the VENDOR user with the role at that vendor and emails a 48 h invitation code (accept at the vendor portal). Each call is a new invite.',
    'vendors.onboard',
    sagaSchema,
    { status: 201, write: true },
  ),
  backfill: doc(
    'Vendor backfill (D-79)',
    'Run once with `dryRun: true`, read the report, then `dryRun: false`. Creates a LEGACY_UNVERIFIED profile for every warehouse vendor (same id), Duplicate GSTIN tasks, and links advertisers whose GSTIN matches exactly one vendor. Re-runnable.',
    'vendors.onboard',
    report,
    { write: true, errors: [409, 503] },
  ),
};

const svc = (req: FastifyRequest) => req.diScope.resolve('linksService');

/** `/admin/vendors` — links, invites and the backfill. */
export const linksAdminRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Body: LinkInput }>(
    '/links',
    {
      schema: {
        body: Joi.object({
          advertiserId: ID.required(),
          mode: Joi.string().valid('CREATE', 'PICK').required(),
          vendorId: ID.when('mode', { is: 'PICK', then: Joi.required(), otherwise: Joi.forbidden() }),
          reason: REASON.required(),
          gstinMismatchReason: REASON,
        }),
        ...routeDocs(D.link),
      },
      preHandler: adminWrite('vendors.onboard'),
    },
    async (req, reply) => reply.code(201).send(ok(await svc(req).startLink(callerOf(req), req.body))),
  );
  app.post<{ Body: InviteInput }>(
    '/invites',
    {
      schema: {
        body: Joi.object({
          vendorId: ID.required(),
          email: Joi.string().trim().lowercase().email().max(254).required(),
          fullName: Joi.string().trim().min(2).max(120).required(),
          phone: PHONE,
          roleKey: Joi.string().valid('vendor_admin', 'vendor_marketing', 'vendor_viewer', 'vendor_field_exec').default('vendor_admin'),
          reason: REASON.required(),
        }),
        ...routeDocs(D.invite),
      },
      preHandler: adminWrite('vendors.onboard'),
    },
    async (req, reply) => reply.code(201).send(ok(await svc(req).invite(callerOf(req), req.body))),
  );
  app.post<{ Body: { dryRun: boolean } }>(
    '/backfill',
    { schema: { body: Joi.object({ dryRun: Joi.boolean().required() }), ...routeDocs(D.backfill) }, preHandler: adminWrite('vendors.onboard') },
    async (req) => ok(await svc(req).backfill(callerOf(req), req.body.dryRun)),
  );
};
