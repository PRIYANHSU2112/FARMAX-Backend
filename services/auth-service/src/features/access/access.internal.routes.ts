import { ConflictError, ForbiddenError } from '@farmx/common/errors';
import { internalAuth } from '@farmx/common/middleware';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import type { TeamStatus, VendorInviteInput } from './access.vendor.js';
import { VENDOR_ROLE_TEMPLATES } from './permissions.catalog.js';

const ID = Joi.string().guid();
const REASON = Joi.string().trim().min(3).max(500).required();
const INVITE_KEY = Joi.string()
  .pattern(/^(?:(app|adv|vendor):[0-9a-f-]{36}(:\d{1,6})?|team:[0-9a-f-]{36}:[0-9a-f-]{36})$/)
  .required();
const PHONE = Joi.string()
  .trim()
  .pattern(/^\+[1-9]\d{7,14}$/);

/**
 * Mounted at `/internal/access`, service-to-service only (never routed by the gateway).
 * Not registered when INTERNAL_SERVICE_TOKEN is unset.
 *   GET /:userId/permissions   other services call it when auth's Redis permission cache
 *                              misses (proposed D-23); the call re-populates that cache.
 *                              `warehouses` = extra grants per warehouse (D-56).
 *   GET /recipients            ACTIVE staff holding a permission (GLOBAL, or at one warehouse):
 *                              notification-service PERMISSION audiences.
 *   GET /scope-members         active members of one warehouse and their roles there
 *                              (warehouse-service Team screen, D-56).
 *   GET /warehouse-roles       roles that can be granted at a warehouse, with usage (D-56).
 *   GET /staff                 people by permission or by role: name, status, last login, MFA
 *                              (accounting-service, D-84: who can take care of an item; CA logins).
 * D-79 (vendor-service):
 *   PUT  /vendor-invites/:key          invite a vendor portal user (email only on first insert)
 *   POST /vendor-invites/:key/revoke   saga roll back
 *   POST /vendor-grants/move           advertiser link: VENDOR grants advertiserId → vendorId
 *   POST /vendor-otp/send|verify       vendor application mobile OTP (purpose vendor_application)
 *   POST /vendor-email                 email an applicant (no account yet): resume link, returned / rejected.
 *                                      Same sender as invites; one send per key (24 h).
 * D-79 P4:
 *   POST /user-otp/send|verify          OTP-confirmed agreement acceptance (vendor user's own mobile);
 *                                       P9 assisted_order: the farmer confirms a rep-built order (farmer's mobile)
 *   GET  /vendor-roles                  the four fixed vendor roles and their permissions (role matrix)
 *   GET  /vendor-team/:vendorId         team list (role, MFA, status); invites use PUT /vendor-invites/team:<vendor>:<uuid>
 *   POST /vendor-team/:vendorId/users/:userId[/remove]   role / activate / deactivate / remove (Last Vendor Admin rule)
 */
export const accessInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  // onRequest: callers without the token learn nothing about the API (runs before validation).
  const guard = internalAuth(token);

  app.get<{ Params: { userId: string } }>(
    '/:userId/permissions',
    {
      schema: {
        hide: true,
        params: Joi.object({ userId: Joi.string().guid().required() }),
      },
      onRequest: [guard],
    },
    async (request) => {
      const access = await request.diScope
        .resolve('accessService')
        .getUserAccess(request.params.userId);
      return {
        success: true,
        data: {
          permissions: access.permissions,
          warehouses: access.warehouses,
          vendors: access.vendors,
        },
      };
    },
  );

  app.get<{ Querystring: { permission: string; warehouseId?: string; vendorId?: string } }>(
    '/recipients',
    {
      schema: {
        hide: true,
        querystring: Joi.object({
          permission: Joi.string()
            .pattern(/^[a-z_]+\.[a-z_]+$/)
            .max(80)
            .required(),
          warehouseId: Joi.string().guid(),
          // D-73: holders at this VENDOR scope only (vendor users, never GLOBAL staff).
          vendorId: Joi.string().guid(),
        }).oxor('warehouseId', 'vendorId'),
      },
      onRequest: [guard],
    },
    async (request) => {
      const { permission, warehouseId, vendorId } = request.query;
      const holders = await request.diScope
        .resolve('accessService')
        .listPermissionHolderIds(permission, warehouseId ?? null, vendorId ?? null);
      const userIds = await request.diScope
        .resolve('usersService')
        .filterActiveIds(holders, vendorId === undefined ? 'INTERNAL' : 'VENDOR');
      return { success: true, data: { userIds } };
    },
  );

  app.get<{ Querystring: { scopeType: 'WAREHOUSE'; scopeId: string } }>(
    '/scope-members',
    {
      schema: {
        hide: true,
        querystring: Joi.object({
          scopeType: Joi.string().valid('WAREHOUSE').required(),
          scopeId: Joi.string().guid().required(),
        }),
      },
      onRequest: [guard],
    },
    async (request) => {
      const { scopeType, scopeId } = request.query;
      const members = await request.diScope
        .resolve('accessService')
        .listScopeMembers(scopeType, scopeId);
      return { success: true, data: { members } };
    },
  );

  app.get('/warehouse-roles', { schema: { hide: true }, onRequest: [guard] }, async (request) => {
    const roles = await request.diScope.resolve('accessService').listWarehouseRoleTemplates();
    return { success: true, data: { roles } };
  });

  app.get<{ Querystring: { permission?: string; roleKey?: string } }>(
    '/staff',
    {
      schema: {
        hide: true,
        querystring: Joi.object({
          permission: Joi.string()
            .pattern(/^[a-z_]+\.[a-z_]+$/)
            .max(80),
          roleKey: Joi.string()
            .pattern(/^[a-z0-9_]+$/)
            .max(60),
        }).xor('permission', 'roleKey'),
      },
      onRequest: [guard],
    },
    async (request) => {
      const { accessRepository, usersRepository, authRepository } = app.diContainer.cradle;
      const { permission, roleKey = '' } = request.query;
      const ids =
        permission === undefined
          ? await accessRepository.listActiveHolderIds(roleKey, new Date())
          : await accessRepository.listPermissionHolderIds(permission, null, new Date());
      const [users, mfa] = await Promise.all([
        usersRepository.teamFacts(ids),
        authRepository.withVerifiedFactor(ids),
      ]);
      return {
        success: true,
        data: users
          .map(({ id, fullName, email, status, lastLoginAt }) => ({
            id,
            fullName,
            email,
            status,
            lastLoginAt,
            mfa: mfa.has(id),
          }))
          .sort((a, b) => a.fullName.localeCompare(b.fullName)),
      };
    },
  );

  const vendorAccess = () => app.diContainer.resolve('vendorAccessService');

  app.put<{ Params: { key: string }; Body: VendorInviteInput }>(
    '/vendor-invites/:key',
    {
      schema: {
        hide: true,
        params: Joi.object({ key: INVITE_KEY }),
        body: Joi.object({
          vendorId: ID.required(),
          email: Joi.string().trim().lowercase().email().max(254).required(),
          fullName: Joi.string().trim().min(2).max(120).required(),
          phone: PHONE,
          roleKey: Joi.string()
            .valid('vendor_admin', 'vendor_marketing', 'vendor_viewer', 'vendor_field_exec')
            .default('vendor_admin'),
          actorUserId: ID.required(),
          reason: REASON,
          requestId: Joi.string().max(64),
        }),
      },
      onRequest: [guard],
    },
    async (request) => ({
      success: true,
      data: await vendorAccess().invite(request.params.key, request.body),
    }),
  );

  app.post<{ Params: { key: string }; Body: { actorUserId: string; reason: string } }>(
    '/vendor-invites/:key/revoke',
    {
      schema: {
        hide: true,
        params: Joi.object({ key: INVITE_KEY }),
        body: Joi.object({ actorUserId: ID.required(), reason: REASON }),
      },
      onRequest: [guard],
    },
    async (request) => ({
      success: true,
      data: await vendorAccess().revoke(
        request.params.key,
        request.body.actorUserId,
        request.body.reason,
      ),
    }),
  );

  app.post<{
    Body: {
      key: string;
      fromScopeId: string;
      toScopeId: string;
      actorUserId: string;
      reason: string;
      ids?: string[];
    };
  }>(
    '/vendor-grants/move',
    {
      schema: {
        hide: true,
        body: Joi.object({
          key: Joi.string().max(80).required(),
          fromScopeId: ID.required(),
          toScopeId: ID.required(),
          actorUserId: ID.required(),
          reason: REASON,
          ids: Joi.array().items(ID.required()).max(5_000),
        }),
      },
      onRequest: [guard],
    },
    async (request) => ({ success: true, data: await vendorAccess().moveGrants(request.body) }),
  );

  app.post<{ Body: { phone: string } }>(
    '/vendor-otp/send',
    { schema: { hide: true, body: Joi.object({ phone: PHONE.required() }) }, onRequest: [guard] },
    async (request) => {
      const { otpService, smsSender } = app.diContainer.cradle;
      const { phone } = request.body;
      const sent = await otpService.issue('vendor_application', phone, (code) =>
        smsSender.send(
          phone,
          `${code} is your FarmX vendor application code. Valid for 5 minutes. Do not share it.`,
        ),
      );
      return { success: true, data: sent };
    },
  );

  app.post<{ Body: { phone: string; code: string } }>(
    '/vendor-otp/verify',
    {
      schema: {
        hide: true,
        body: Joi.object({
          phone: PHONE.required(),
          code: Joi.string()
            .pattern(/^\d{6}$/)
            .required(),
        }),
      },
      onRequest: [guard],
    },
    async (request) => ({
      success: true,
      data: {
        result: await app.diContainer
          .resolve('otpService')
          .verify('vendor_application', request.body.phone, request.body.code),
      },
    }),
  );

  app.post<{ Body: { key: string; to: string; subject: string; text: string } }>(
    '/vendor-email',
    {
      schema: {
        hide: true,
        body: Joi.object({
          key: Joi.string().trim().pattern(/^[\w:.-]{8,120}$/).required(),
          to: Joi.string().trim().email().max(254).required(),
          subject: Joi.string().trim().min(3).max(160).required(),
          text: Joi.string().trim().min(3).max(4000).required(),
        }),
      },
      onRequest: [guard],
    },
    async (request) => {
      const { redis, emailSender } = app.diContainer.cradle;
      const { key, to, subject, text } = request.body;
      // Retries of the same notice (saga / relay re-runs) send nothing new.
      const first = (await redis.set(`auth:vendor-email:${key}`, '1', 'EX', 86_400, 'NX')) !== null;
      if (first) await emailSender.send(to, subject, text);
      return { success: true, data: { sent: first } };
    },
  );
  // ── D-79 P4: agreement acceptance OTP (to the vendor user's own mobile) and the vendor team ──

  // vendor_agreement → the VENDOR user's own mobile; assisted_order (D-79 P9) → the CUSTOMER's mobile.
  const USER_OTP = Joi.string().valid('vendor_agreement', 'assisted_order').required();
  const OTP_USER_TYPE = { vendor_agreement: 'VENDOR', assisted_order: 'CUSTOMER' } as const;
  const CONTEXT = Joi.object({
    rep: Joi.string().trim().max(60).required(),
    product: Joi.string().trim().max(80).required(),
    qty: Joi.number().integer().min(1).max(99_999).required(),
    amount: Joi.string().pattern(/^\d{1,12}(\.\d{1,2})?$/).required(),
  });
  interface OtpContext { rep: string; product: string; qty: number; amount: string }
  const otpText = (purpose: 'vendor_agreement' | 'assisted_order', code: string, c?: OtpContext) =>
    purpose === 'assisted_order' && c !== undefined
      ? `${code} is your FarmX code to confirm ${String(c.qty)} x ${c.product} for Rs ${c.amount}, booked by ${c.rep}. Valid for 5 minutes. Share it only with this rep.`
      : `${code} is your FarmX code to accept an agreement. Valid for 5 minutes. Do not share it.`;

  app.post<{ Body: { userId: string; purpose: 'vendor_agreement' | 'assisted_order'; context?: OtpContext } }>(
    '/user-otp/send',
    {
      schema: {
        hide: true,
        body: Joi.object({
          userId: ID.required(),
          purpose: USER_OTP,
          context: CONTEXT.when('purpose', { is: 'assisted_order', then: Joi.required(), otherwise: Joi.forbidden() }),
        }),
      },
      onRequest: [guard],
    },
    async (request) => {
      const { otpService, smsSender, usersRepository } = app.diContainer.cradle;
      const user = await usersRepository.findContact(request.body.userId);
      if (user?.userType !== OTP_USER_TYPE[request.body.purpose] || user.status !== 'ACTIVE')
        throw new ForbiddenError(request.body.purpose === 'assisted_order' ? 'This farmer account cannot confirm orders' : 'Only an active vendor portal user can confirm');
      if (user.phone === null || !user.phoneVerified)
        throw new ConflictError('Add and verify your mobile number first', {
          details: { reason: 'NO_VERIFIED_MOBILE' },
        });
      const phone = user.phone;
      const sent = await otpService.issue(request.body.purpose, phone, (code) =>
        smsSender.send(phone, otpText(request.body.purpose, code, request.body.context)),
      );
      return {
        success: true,
        data: { ...sent, sentTo: phone.replace(/^(.{3}).*(.{4})$/, '$1******$2') },
      };
    },
  );

  app.post<{ Body: { userId: string; purpose: 'vendor_agreement' | 'assisted_order'; code: string } }>(
    '/user-otp/verify',
    {
      schema: {
        hide: true,
        body: Joi.object({
          userId: ID.required(),
          purpose: USER_OTP,
          code: Joi.string()
            .pattern(/^\d{6}$/)
            .required(),
        }),
      },
      onRequest: [guard],
    },
    async (request) => {
      const { otpService, usersRepository } = app.diContainer.cradle;
      const user = await usersRepository.findContact(request.body.userId);
      if (user?.userType !== OTP_USER_TYPE[request.body.purpose] || user.phone === null)
        return { success: true, data: { result: 'invalid' } };
      const result = await otpService.verify(request.body.purpose, user.phone, request.body.code);
      // The acceptance record keeps who confirmed: name + masked mobile (never the full number).
      return {
        success: true,
        data: {
          result,
          ...(result === 'ok'
            ? { fullName: user.fullName, phoneMasked: user.phone.replace(/^(.{3}).*(.{4})$/, '$1******$2') }
            : {}),
        },
      };
    },
  );

  app.get('/vendor-roles', { schema: { hide: true }, onRequest: [guard] }, async () => ({
    success: true,
    data: VENDOR_ROLE_TEMPLATES.map((r) => ({ key: r.key, name: r.name, permissions: [...r.permissions] })),
  }));

  const ROLE_KEY = Joi.string().valid(...VENDOR_ROLE_TEMPLATES.map((r) => r.key));

  app.get<{
    Params: { vendorId: string };
    Querystring: { roleKey?: string; status?: TeamStatus; q?: string; cursor?: string; limit: number };
  }>(
    '/vendor-team/:vendorId',
    {
      schema: {
        hide: true,
        params: Joi.object({ vendorId: ID.required() }),
        querystring: Joi.object({
          roleKey: ROLE_KEY,
          status: Joi.string().valid('ACTIVE', 'INVITED', 'DEACTIVATED'),
          q: Joi.string().trim().max(80).allow(''),
          cursor: ID,
          limit: Joi.number().integer().min(1).max(100).default(50),
        }),
      },
      onRequest: [guard],
    },
    async (request) => {
      const page = await vendorAccess().team(request.params.vendorId, request.query);
      return {
        success: true,
        data: page.items,
        meta: { nextCursor: page.nextCursor, limit: request.query.limit },
      };
    },
  );

  app.post<{
    Params: { vendorId: string; userId: string };
    Body: { roleKey?: string; status?: 'ACTIVE' | 'DEACTIVATED'; actorUserId: string; reason: string };
  }>(
    '/vendor-team/:vendorId/users/:userId',
    {
      schema: {
        hide: true,
        params: Joi.object({ vendorId: ID.required(), userId: ID.required() }),
        body: Joi.object({
          roleKey: ROLE_KEY,
          status: Joi.string().valid('ACTIVE', 'DEACTIVATED'),
          actorUserId: ID.required(),
          reason: REASON,
        }).or('roleKey', 'status'),
      },
      onRequest: [guard],
    },
    async (request) => ({
      success: true,
      data: await vendorAccess().updateMember(request.params.vendorId, request.params.userId, request.body),
    }),
  );

  app.post<{
    Params: { vendorId: string; userId: string };
    Body: { actorUserId: string; reason: string };
  }>(
    '/vendor-team/:vendorId/users/:userId/remove',
    {
      schema: {
        hide: true,
        params: Joi.object({ vendorId: ID.required(), userId: ID.required() }),
        body: Joi.object({ actorUserId: ID.required(), reason: REASON }),
      },
      onRequest: [guard],
    },
    async (request) => ({
      success: true,
      data: await vendorAccess().removeMember(
        request.params.vendorId,
        request.params.userId,
        request.body.actorUserId,
        request.body.reason,
      ),
    }),
  );
};
