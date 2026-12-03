import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { internalGuard } from '../../middleware/guards.js';
import type { FundAccountInput, PayoutInput } from './payouts.service.js';

const NAME = Joi.string()
  .trim()
  .min(2)
  .max(120)
  .pattern(/^[A-Za-z][A-Za-z .'-]*$/);
const ID = Joi.string().guid().required();

const fundAccountBody = Joi.object({
  ownerType: Joi.string().valid('DRIVER').required(),
  ownerId: ID,
  account: Joi.alternatives()
    .try(
      Joi.object({
        type: Joi.string().valid('BANK_ACCOUNT').required(),
        name: NAME.required(),
        ifsc: Joi.string()
          .uppercase()
          .pattern(/^[A-Z]{4}0[A-Z0-9]{6}$/)
          .required(),
        accountNumber: Joi.string()
          .pattern(/^\d{9,18}$/)
          .required(),
      }),
      Joi.object({
        type: Joi.string().valid('VPA').required(),
        name: NAME.required(),
        vpa: Joi.string()
          .pattern(/^[A-Za-z0-9._-]{2,256}@[A-Za-z]{2,64}$/)
          .required(),
      }),
    )
    .required(),
});

const payoutBody = Joi.object({
  sourceType: Joi.string()
    .pattern(/^[A-Z_]{3,30}$/)
    .required(),
  sourceRef: Joi.string()
    .pattern(/^[A-Za-z0-9:_-]{8,80}$/)
    .required(),
  fundAccountId: ID,
  // ₹1 … ₹5 lakh (IMPS limit per payout).
  amountPaise: Joi.number().integer().min(100).max(50_000_000).required(),
  narration: Joi.string().pattern(/^[A-Za-z0-9 ]{1,30}$/),
});

/**
 * Mounted at `/internal/payouts` (service token; never routed by the gateway; not in Swagger).
 * Called by logistics-service (driver bank accounts and daily statement payouts).
 */
export const payoutsInternalRoutes: FastifyPluginAsync = async (app) => {
  const guard = internalGuard(app);
  if (guard === null) return;
  const svc = (req: FastifyRequest) => req.diScope.resolve('payoutsService');
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;

  app.post<{ Body: FundAccountInput }>(
    '/fund-accounts',
    { schema: { hide: true, body: fundAccountBody }, onRequest: [guard] },
    async (req) => ok(await svc(req).createFundAccount(req.body)),
  );
  app.get(
    '/fund-accounts/:id',
    { schema: { hide: true, params: Joi.object({ id: ID }) }, onRequest: [guard] },
    async (req) => ok(await svc(req).fundAccount(id(req))),
  );
  app.get(
    '/ifsc/:code',
    {
      schema: {
        hide: true,
        params: Joi.object({
          code: Joi.string()
            .uppercase()
            .pattern(/^[A-Z]{4}0[A-Z0-9]{6}$/)
            .required(),
        }),
      },
      onRequest: [guard],
    },
    async (req) => ok(await svc(req).ifsc((req.params as { code: string }).code)),
  );
  app.post<{ Body: PayoutInput }>(
    '/',
    { schema: { hide: true, body: payoutBody }, onRequest: [guard] },
    async (req) => ok(await svc(req).createPayout(req.body)),
  );
  app.get(
    '/:id',
    { schema: { hide: true, params: Joi.object({ id: ID }) }, onRequest: [guard] },
    async (req) => ok(await svc(req).payout(id(req))),
  );
};
