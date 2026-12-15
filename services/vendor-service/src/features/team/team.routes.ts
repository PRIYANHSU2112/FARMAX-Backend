import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { AUTH_VENDOR, VENDOR_PORTAL_TAG, docOf } from '../../docs/shared.js';
import { vendor, vendorCallerOf, vendorWrite } from '../../middleware/guards.js';
import { ID, PAGE } from '../../middleware/http.js';
import { type PortalRole, ROLE_KEYS } from './team.service.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('teamService');
const ROLE = Joi.string().valid(...Object.keys(ROLE_KEYS));
const MANAGE = 'vendor_portal.team_manage';
const userParams = { params: Joi.object({ id: ID.required() }) };

const vdoc = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);
const member = Joi.object({
  userId: Joi.string(),
  name: Joi.string(),
  email: Joi.string().allow(null),
  mobileMasked: Joi.string().allow(null),
  role: ROLE,
  mfa: Joi.string().valid('ON', 'OFF'),
  status: Joi.string().valid('ACTIVE', 'INVITED', 'DEACTIVATED'),
  lastSeenAt: Joi.string().allow(null),
});
const D = {
  list: vdoc('Team (#112)', 'People with access to your company in the portal: role, 2-step sign-in, status.', MANAGE, member, { paginated: true, errors: [403, 422] }),
  invite: vdoc('Invite (#113)', 'One of the four fixed roles; they get an email with a one-time password and must set up 2-step sign-in. 409 ALREADY_MEMBER / EMAIL_IN_USE.', MANAGE, Joi.object({ userId: Joi.string(), invitationSent: Joi.boolean() }), {
    status: 201,
    errors: [403, 409, 422],
  }),
  update: vdoc('Change role / activate / deactivate (#114)', 'At your company only. Never your own account (403). 409 LAST_VENDOR_ADMIN when it would leave no Vendor Admin. Their sessions end so the change applies at once.', MANAGE, Joi.object({ changed: Joi.boolean() }), {
    errors: [403, 404, 409, 422],
  }),
  remove: vdoc('Remove (#115)', 'Revokes every grant at your company and ends their sessions. Same Last Vendor Admin rule.', MANAGE, Joi.object({ removed: Joi.boolean() }), { errors: [403, 409] }),
  matrix: vdoc(
    'Role matrix (#116)',
    'Module × role access (FULL / READ / NONE), read-only: the four roles are fixed by FarmX.',
    'vendor_portal.view',
    Joi.object({ modules: Joi.array().items(Joi.object({ key: Joi.string(), label: Joi.string() })), access: Joi.object().pattern(ROLE, Joi.object().pattern(Joi.string(), Joi.string().valid('FULL', 'READ', 'NONE'))) }),
    { errors: [403] },
  ),
};

/** Mounted at `/vendor` (gateway `/v1/vendor/users`, `/v1/vendor/roles/matrix`). */
export const teamRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { role?: PortalRole; status?: string; q?: string; cursor?: string; limit: number } }>(
    '/users',
    { schema: { querystring: Joi.object({ role: ROLE, status: Joi.string().valid('ACTIVE', 'INVITED', 'DEACTIVATED'), q: Joi.string().trim().max(80).allow(''), ...PAGE }), ...routeDocs(D.list) }, preHandler: vendor(MANAGE) },
    async (req) => paginated(await svc(req).list(vendorCallerOf(req), req.query)),
  );
  app.post<{ Body: { name: string; email: string; mobile: string; role: PortalRole } }>(
    '/users',
    {
      schema: {
        body: Joi.object({
          name: Joi.string().trim().min(2).max(120).required(),
          email: Joi.string().trim().lowercase().email().max(254).required(),
          mobile: Joi.string()
            .trim()
            .pattern(/^(\+91)?[6-9]\d{9}$/)
            .required()
            .messages({ 'string.pattern.base': 'must be a 10-digit Indian mobile number' }),
          role: ROLE.required(),
        }),
        ...routeDocs(D.invite),
      },
      preHandler: vendorWrite(MANAGE),
    },
    async (req, reply) => reply.code(201).send(ok(await svc(req).invite(vendorCallerOf(req), req.body))),
  );
  app.patch<{ Params: { id: string }; Body: { role?: PortalRole; status?: 'ACTIVE' | 'DEACTIVATED' } }>(
    '/users/:id',
    { schema: { ...userParams, body: Joi.object({ role: ROLE, status: Joi.string().valid('ACTIVE', 'DEACTIVATED') }).or('role', 'status'), ...routeDocs(D.update) }, preHandler: vendorWrite(MANAGE) },
    async (req) => ok(await svc(req).update(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.delete<{ Params: { id: string } }>('/users/:id', { schema: { ...userParams, ...routeDocs(D.remove) }, preHandler: vendorWrite(MANAGE) }, async (req) =>
    ok(await svc(req).remove(vendorCallerOf(req), req.params.id)),
  );
  app.get('/roles/matrix', { schema: routeDocs(D.matrix), preHandler: vendor('vendor_portal.view') }, async (req) => ok(await svc(req).matrix()));
};
