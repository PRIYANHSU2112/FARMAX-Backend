import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { toPaise } from '../../adapters/money.js';
import type { VerifyInput } from '../../adapters/payment-client.js';
import { vendor, vendorOf } from '../../middleware/guards.js';
import { requireIdempotencyKey, sendIdempotent } from '../../middleware/idempotency.js';
import { PAYMENT_DOCS } from './payments.docs.js';
import { mockPaySchema, startTopupSchema, verifyTopupSchema } from './payments.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('paymentsService');

/** Mounted at `/vendor/ads`: wallet top-ups (+ the dev mock gateway). */
export const paymentsVendorRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Body: { amount: string } }>(
    '/wallet/topups',
    {
      schema: { ...startTopupSchema, ...routeDocs(PAYMENT_DOCS.startTopup) },
      preHandler: [...vendor('vendor_ads.manage'), requireIdempotencyKey],
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'topup.start', 201, () =>
        svc(req).startTopup(vendorOf(req), toPaise(req.body.amount)),
      ),
  );
  app.post<{ Params: { id: string }; Body: VerifyInput }>(
    '/wallet/topups/:id/verify',
    {
      schema: { ...verifyTopupSchema, ...routeDocs(PAYMENT_DOCS.verifyTopup) },
      preHandler: [...vendor('vendor_ads.manage'), requireIdempotencyKey],
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'topup.verify', 200, () =>
        svc(req).verifyTopup(vendorOf(req), req.params.id, req.body),
      ),
  );
  if (app.diContainer.resolve('config').APP_ENV !== 'prod')
    app.post<{ Params: { id: string }; Body: { outcome: 'succeed' | 'fail' } }>(
      '/payments/:id/mock-pay',
      {
        schema: { ...mockPaySchema, ...routeDocs(PAYMENT_DOCS.mockPay) },
        preHandler: vendor('vendor_ads.manage'),
      },
      async (req) => ok(await svc(req).mockPay(vendorOf(req), req.params.id, req.body.outcome)),
    );
};
