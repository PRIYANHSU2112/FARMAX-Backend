import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { UnauthorizedError, ValidationError } from '@farmx/common/errors';
import { type FeedQuery, feedPage, feedPosition, feedQuery } from '@farmx/common/feeds';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { AuthUser } from '@farmx/common/types';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  admin,
  adminWrite,
  customerWrite,
  internalGuard,
  requireCustomer,
} from '../../middleware/guards.js';
import { actorOf } from '../audit/index.js';
import { PAYMENT_DOCS } from './payments.docs.js';
import {
  type CreateAdsPaymentInput,
  type CreatePaymentInput,
  type CreateTopupPaymentInput,
  type CreateVetPaymentInput,
  type MockPayInput,
  type PaymentListQuery,
  type VerifyInput,
  toPaymentView,
} from './payments.types.js';
import {
  cancelSchema,
  createAdsPaymentSchema,
  createPaymentSchema,
  createTopupPaymentSchema,
  createVetPaymentSchema,
  getPaymentSchema,
  internalMockPaySchema,
  internalVerifySchema,
  listPaymentsSchema,
  mockPaySchema,
  verifySchema,
  paymentStatsSchema,
} from './payments.validation.js';

interface IdParams {
  id: string;
}

const svc = (req: FastifyRequest) => req.diScope.resolve('paymentsService');
const userOf = (req: FastifyRequest): AuthUser => {
  if (req.user === null) throw new UnauthorizedError();
  return req.user;
};

/** Mounted at `/payments` (gateway: `/v1/payments`). Buyers only, own payments only. */
export const paymentsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: IdParams }>(
    '/:id',
    {
      schema: { ...getPaymentSchema, ...routeDocs(PAYMENT_DOCS.get) },
      preHandler: requireCustomer,
    },
    async (req) => ok(await svc(req).getForUser(userOf(req), req.params.id)),
  );
  app.post<{ Params: IdParams; Body: VerifyInput }>(
    '/:id/verify',
    {
      schema: { ...verifySchema, ...routeDocs(PAYMENT_DOCS.verify) },
      preHandler: customerWrite('verify', 20),
    },
    async (req) => ok(await svc(req).verify(userOf(req), req.params.id, req.body)),
  );

  app.post<{ Params: IdParams }>(
    '/:id/refresh',
    {
      schema: { ...getPaymentSchema, ...routeDocs(PAYMENT_DOCS.refresh) },
      preHandler: customerWrite('payment-refresh', 20),
    },
    async (req) => ok(await svc(req).refreshForUser(userOf(req), req.params.id)),
  );

  // Mock gateway checkout: registered ONLY when PAYMENT_PROVIDER=mock (refused in prod).
  if (app.diContainer.resolve('config').PAYMENT_PROVIDER !== 'mock') return;
  app.post<{ Params: IdParams; Body: MockPayInput }>(
    '/:id/mock/succeed',
    {
      schema: { ...mockPaySchema, ...routeDocs(PAYMENT_DOCS.mockSucceed) },
      preHandler: customerWrite('mock-pay', 20),
    },
    async (req) => ok(await svc(req).mockPay(userOf(req), req.params.id, req.body, 'captured')),
  );
  app.post<{ Params: IdParams; Body: MockPayInput }>(
    '/:id/mock/fail',
    {
      schema: { ...mockPaySchema, ...routeDocs(PAYMENT_DOCS.mockFail) },
      preHandler: customerWrite('mock-pay', 20),
    },
    async (req) => ok(await svc(req).mockPay(userOf(req), req.params.id, req.body, 'failed')),
  );
};

/** Mounted at `/admin/payments` (gateway: `/v1/admin/payments`). Staff only. */
export const paymentsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: PaymentListQuery }>(
    '/',
    {
      schema: { ...listPaymentsSchema, ...routeDocs(PAYMENT_DOCS.adminList) },
      preHandler: admin('payments.view'),
    },
    async (req) => paginated(await svc(req).list(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/stats',
    {
      schema: { ...paymentStatsSchema, ...routeDocs(PAYMENT_DOCS.adminStats) },
      preHandler: admin('payments.view'),
    },
    async (req) => ok(await svc(req).stats(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/metrics',
    {
      schema: { querystring: statsQuery(), ...routeDocs(PAYMENT_DOCS.adminMetrics) },
      preHandler: admin('payments.view'),
    },
    async (req) => ok(await req.diScope.resolve('paymentMetrics').rails(req.query)),
  );
  app.get<{ Params: IdParams }>(
    '/:id',
    {
      schema: { ...getPaymentSchema, ...routeDocs(PAYMENT_DOCS.adminGet) },
      preHandler: admin('payments.view'),
    },
    async (req) => {
      const p = await svc(req).get(req.params.id);
      const [attempts, refunds, webhooks] = await Promise.all([
        svc(req).attempts(p.id),
        req.diScope.resolve('refundsService').forPayment(p.id),
        p.providerOrderId === null
          ? Promise.resolve([])
          : req.diScope.resolve('webhooksService').forPaymentOrder(p.providerOrderId),
      ]);
      return ok({ ...toPaymentView(p), attempts, refunds, webhooks });
    },
  );
  app.post<{ Params: IdParams }>(
    '/:id/reconcile',
    {
      schema: { ...getPaymentSchema, ...routeDocs(PAYMENT_DOCS.reconcile) },
      preHandler: adminWrite('payments.reconcile'),
    },
    async (req) => ok(await svc(req).adminReconcile(actorOf(req), req.params.id)),
  );
};

/**
 * Mounted at `/internal/payments` (service token; never routed by the gateway; not in Swagger).
 * Called by order-service checkout ("create / reuse"), order timeout ("live status") and cancel,
 * by wallet-service (top-up payment, live status), vet-service (vet fees, cancel) and ads-service
 * (bookings and ad-wallet top-ups for VENDOR users, who cannot call /v1/payments: verify and the
 * dev mock checkout go through here with the vendor's user id).
 */
export const paymentsInternalRoutes: FastifyPluginAsync = async (app) => {
  const guard = internalGuard(app);
  if (guard === null) return;

  app.post<{ Body: CreatePaymentInput }>(
    '/',
    { schema: { hide: true, ...createPaymentSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).createForOrder(req.body)),
  );
  app.post<{ Body: CreateTopupPaymentInput }>(
    '/topups',
    { schema: { hide: true, ...createTopupPaymentSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).createForTopup(req.body)),
  );
  // D-63: vet-service consultation / lab booking fee (idempotent per referenceId).
  app.post<{ Body: CreateVetPaymentInput }>(
    '/vet',
    { schema: { hide: true, ...createVetPaymentSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).createForVet(req.body)),
  );
  // D-73: ads-service booking / ad-wallet top-up (idempotent per referenceId).
  app.post<{ Body: CreateAdsPaymentInput }>(
    '/ads',
    { schema: { hide: true, ...createAdsPaymentSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).createForAds(req.body)),
  );
  app.post<{ Params: IdParams; Body: VerifyInput & { userId: string } }>(
    '/:id/verify',
    { schema: { hide: true, ...internalVerifySchema }, onRequest: [guard] },
    async (req) => {
      const { userId, ...input } = req.body;
      return ok(await svc(req).verify({ id: userId }, req.params.id, input));
    },
  );
  if (app.diContainer.resolve('config').PAYMENT_PROVIDER === 'mock')
    for (const outcome of ['succeed', 'fail'] as const)
      app.post<{ Params: IdParams; Body: MockPayInput & { userId: string } }>(
        `/:id/mock/${outcome}`,
        { schema: { hide: true, ...internalMockPaySchema }, onRequest: [guard] },
        async (req) => {
          const { userId, ...input } = req.body;
          const result = outcome === 'succeed' ? 'captured' : 'failed';
          return ok(await svc(req).mockPay({ id: userId }, req.params.id, input, result));
        },
      );
  // D-84 accounting-service: money that came in, in change order.
  app.get<{ Querystring: FeedQuery }>(
    '/accounting',
    { schema: { hide: true, querystring: feedQuery }, onRequest: [guard] },
    async (req) =>
      ok(
        feedPage(
          await req.diScope
            .resolve('paymentsRepository')
            .captures(feedPosition(req.query.after), req.query.limit),
        ),
      ),
  );
  // D-57b W3.18 (warehouse-service payments view): capture clearance SLA for a period.
  app.get<{ Querystring: { from?: string; to?: string } }>(
    '/stats',
    { schema: { hide: true }, onRequest: [guard] },
    async (req) => {
      const to = req.query.to === undefined ? new Date() : new Date(req.query.to);
      const from =
        req.query.from === undefined
          ? new Date(to.getTime() - 30 * 86_400_000)
          : new Date(req.query.from);
      if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to)
        throw new ValidationError([{ path: 'querystring.from', message: 'must be before `to`' }]);
      return ok({
        from,
        to,
        ...(await req.diScope.resolve('paymentsRepository').stats(from, to)),
      });
    },
  );
  app.get<{ Params: IdParams }>(
    '/:id',
    { schema: { hide: true, ...getPaymentSchema }, onRequest: [guard] },
    async (req) => ok(toPaymentView(await svc(req).get(req.params.id))),
  );
  app.get<{ Params: IdParams }>(
    '/:id/live-status',
    { schema: { hide: true, ...getPaymentSchema }, onRequest: [guard] },
    async (req) => ok(toPaymentView(await svc(req).liveStatus(req.params.id))),
  );
  app.post<{ Params: IdParams; Body: { reason: string } }>(
    '/:id/cancel',
    { schema: { hide: true, ...cancelSchema }, onRequest: [guard] },
    async (req) => ok(toPaymentView(await svc(req).cancel(req.params.id, req.body.reason))),
  );
};
