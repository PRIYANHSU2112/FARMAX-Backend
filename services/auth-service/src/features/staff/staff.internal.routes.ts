import { internalAuth } from '@farmx/common/middleware';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import type {
  InviteStaffInput,
  ResendInvitationInput,
  RevokeStaffInput,
  SetLogisticsPartnerStatusInput,
  UpsertLogisticsPartnerInput,
} from './staff.types.js';

const ID = Joi.string().guid();
const REQUEST_ID = Joi.string().max(64);
const E164 = Joi.string()
  .trim()
  .pattern(/^\+[1-9]\d{7,14}$/);

/**
 * Mounted at `/internal/staff`, service-to-service only (warehouse-service Team screen, D-56;
 * never routed by the gateway, hidden from docs). Not registered without INTERNAL_SERVICE_TOKEN.
 *   POST /invitations            add an employee (create or reuse the account + grant the role)
 *   POST /invitations/resend     new code for a member who has not accepted yet
 *   POST /assignments/revoke     remove a member's role(s) at one warehouse
 *   POST /logistics-partners     D-67: create / link a driver-app account (409 PHONE_IN_USE)
 *   PATCH /logistics-partners/:userId/status   D-67: suspend / re-activate a driver account
 * The acting user's rights are re-checked here (team_manage at the warehouse, no escalation).
 */
export const staffInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const guard = internalAuth(token);
  const svc = () => app.diContainer.resolve('staffService');

  app.post<{ Body: InviteStaffInput }>(
    '/invitations',
    {
      schema: {
        hide: true,
        body: Joi.object({
          email: Joi.string().trim().lowercase().email().max(254).required(),
          fullName: Joi.string().trim().min(2).max(120).required(),
          roleId: ID.required(),
          warehouseId: ID.required(),
          invitedByUserId: ID.required(),
          reason: Joi.string().trim().max(500),
          requestId: REQUEST_ID,
        }),
      },
      onRequest: [guard],
    },
    async (request, reply) =>
      reply.code(201).send({ success: true, data: await svc().invite(request.body) }),
  );

  app.post<{ Body: ResendInvitationInput }>(
    '/invitations/resend',
    {
      schema: {
        hide: true,
        body: Joi.object({
          userId: ID.required(),
          warehouseId: ID.required(),
          requestedByUserId: ID.required(),
          requestId: REQUEST_ID,
        }),
      },
      onRequest: [guard],
    },
    async (request) => ({ success: true, data: await svc().resendInvitation(request.body) }),
  );

  app.post<{ Body: RevokeStaffInput }>(
    '/assignments/revoke',
    {
      schema: {
        hide: true,
        body: Joi.object({
          userId: ID.required(),
          warehouseId: ID.required(),
          roleId: ID,
          revokedByUserId: ID.required(),
          reason: Joi.string().trim().min(3).max(500).required(),
          requestId: REQUEST_ID,
        }),
      },
      onRequest: [guard],
    },
    async (request) => ({ success: true, data: await svc().revoke(request.body) }),
  );

  // D-57b W3.16: step-up TOTP for sensitive warehouse decisions (compliance waiver). The code is
  // single-use (replay-protected); at most 5 wrong codes per user per 15 minutes.
  app.post<{ Body: { userId: string; code: string } }>(
    '/mfa/verify',
    {
      schema: {
        hide: true,
        body: Joi.object({
          userId: ID.required(),
          code: Joi.string()
            .pattern(/^\d{6}$/)
            .required(),
        }),
      },
      onRequest: [guard],
    },
    async (request) => {
      const { redis, mfaService } = app.diContainer.cradle;
      const key = `auth:stepup:fail:${request.body.userId}`;
      const fails = Number((await redis.get(key)) ?? 0);
      if (fails >= 5) return { success: true, data: { valid: false, locked: true } };
      const valid = await mfaService.verify(request.body.userId, { code: request.body.code });
      if (!valid) {
        await redis.incr(key);
        await redis.expire(key, 900);
      }
      return { success: true, data: { valid, locked: false } };
    },
  );

  // D-67 driver app: warehouse-service creates / links the driver's LOGISTICS_PARTNER account
  // (phone OTP login only) and suspends it. logistics.fleet_manage is re-checked here.
  app.post<{ Body: UpsertLogisticsPartnerInput }>(
    '/logistics-partners',
    {
      schema: {
        hide: true,
        body: Joi.object({
          phone: E164.required(),
          fullName: Joi.string().trim().min(2).max(120).required(),
          warehouseId: ID.allow(null).required(),
          actorUserId: ID.required(),
          requestId: REQUEST_ID,
        }),
      },
      onRequest: [guard],
    },
    async (request, reply) => {
      const data = await svc().upsertLogisticsPartner(request.body);
      return reply.code(data.created ? 201 : 200).send({ success: true, data });
    },
  );

  app.patch<{ Params: { userId: string }; Body: SetLogisticsPartnerStatusInput }>(
    '/logistics-partners/:userId/status',
    {
      schema: {
        hide: true,
        params: Joi.object({ userId: ID.required() }),
        body: Joi.object({
          status: Joi.string().valid('ACTIVE', 'SUSPENDED').required(),
          reason: Joi.string().trim().min(3).max(500).required(),
          warehouseId: ID.allow(null).required(),
          actorUserId: ID.required(),
          requestId: REQUEST_ID,
        }),
      },
      onRequest: [guard],
    },
    async (request) => ({
      success: true,
      data: await svc().setLogisticsPartnerStatus(request.params.userId, request.body),
    }),
  );
};
