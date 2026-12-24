import { ConflictError, UnauthorizedError } from '@farmx/common/errors';
import { internalAuth } from '@farmx/common/middleware';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { StatsRange } from '@farmx/common/stats';
import type { AuthUser } from '@farmx/common/types';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { rateLimit, requireAuth } from '../../middleware/guards.js';
import { idempotencyKeyOf } from '../../middleware/http.js';
import { type EnteredIrn, type ShipmentRequest, linesHash } from '../invoices/index.js';
import { fromPaise } from '../pricing/index.js';
import { ORDER_DOCS, ORDERS_TAG } from './orders.docs.js';
import { ledgerDocs } from './orders.ledger.docs.js';
import type {
  CancelInput,
  CheckoutInput,
  DeliveryInput,
  DirectOrderInput,
  OrderListQuery,
} from './orders.types.js';
import {
  buyerCancelSchema,
  checkoutSchema,
  complianceRejectSchema,
  cancelUnpaidSchema,
  directOrderSchema,
  directQuoteSchema,
  shortageRefundSchema,
  cancelLinesSchema,
  internalDeliverySchema,
  listOrdersSchema,
  orderIdSchema,
  quoteSchema,
  shipmentInvoiceSchema,
  shipmentIrnSchema,
  shipmentPdfSchema,
  shipmentVoidSchema,
  rxLineCancelSchema,
  searchDocsSchema,
  statusesSchema,
  loyaltyFactsSchema,
  orderGeoSchema,
  deliveryFeesSchema,
  orderHistorySchema,
  salesReportSchema,
} from './orders.validation.js';
import type { LoyaltyFactsQuery, OrderSearchDocsQuery } from './orders.search.repository.js';

interface IdParams {
  id: string;
}

const svc = (req: FastifyRequest) => req.diScope.resolve('ordersService');
const userOf = (req: FastifyRequest): AuthUser => {
  if (req.user === null) throw new UnauthorizedError();
  return req.user;
};
const ctx = (req: FastifyRequest) => ({ correlationId: req.id });
const buyer = requireAuth('CUSTOMER');
const AUTH_BUYER_LEDGER =
  'Bearer access token of a `CUSTOMER` with full scope. Own orders only; any other id answers 404.';

/** Mounted at `/orders` (gateway: `/v1/orders`). Buyers only; own orders only. */
export const ordersRoutes: FastifyPluginAsync = async (app) => {
  await app.register(ordersCancelRoutes);
  app.post<{ Body: CheckoutInput }>(
    '/checkout',
    {
      schema: { ...checkoutSchema, ...routeDocs(ORDER_DOCS.checkout) },
      preHandler: [buyer, rateLimit('checkout', 10, 60)],
    },
    async (req, reply) => {
      const result = await svc(req).checkout(
        userOf(req),
        idempotencyKeyOf(req),
        req.body,
        ctx(req),
      );
      return reply
        .code(result.replayed ? 200 : 201)
        .send(ok({ order: result.order, payment: result.payment }));
    },
  );
  app.get<{ Querystring: OrderListQuery }>(
    '/',
    { schema: { ...listOrdersSchema, ...routeDocs(ORDER_DOCS.list) }, preHandler: buyer },
    async (req) => paginated(await svc(req).list(userOf(req), req.query)),
  );
  app.get<{ Params: IdParams }>(
    '/:id',
    { schema: { ...orderIdSchema, ...routeDocs(ORDER_DOCS.get) }, preHandler: buyer },
    async (req) => ok(await svc(req).get(userOf(req), req.params.id)),
  );
  app.get<{ Params: IdParams }>(
    '/:id/transactions',
    {
      schema: { ...orderIdSchema, ...routeDocs(ledgerDocs(ORDERS_TAG, AUTH_BUYER_LEDGER)) },
      preHandler: buyer,
    },
    async (req) => ok(await svc(req).transactions(userOf(req), req.params.id)),
  );
  app.post<{ Params: IdParams }>(
    '/:id/pay',
    {
      schema: { ...orderIdSchema, ...routeDocs(ORDER_DOCS.pay) },
      preHandler: [buyer, rateLimit('pay', 20, 60)],
    },
    async (req) => {
      const r = await svc(req).pay(userOf(req), req.params.id, ctx(req));
      return ok({ order: r.order, payment: r.payment });
    },
  );
};

/** Buyer cancellation (registered with the buyer routes). */
export const ordersCancelRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Params: IdParams; Body: Pick<CancelInput, 'lines'> }>(
    '/:id/cancellation-quote',
    {
      schema: { ...quoteSchema, ...routeDocs(ORDER_DOCS.quote) },
      preHandler: [buyer, rateLimit('cancel-quote', 30, 60)],
    },
    async (req) => ok(await svc(req).cancellationQuote(userOf(req), req.params.id, req.body.lines)),
  );
  app.post<{ Params: IdParams; Body: CancelInput }>(
    '/:id/cancel',
    {
      schema: { ...buyerCancelSchema, ...routeDocs(ORDER_DOCS.cancel) },
      preHandler: [buyer, rateLimit('cancel', 10, 60)],
    },
    async (req) =>
      ok(
        await svc(req).cancel(
          userOf(req),
          req.params.id,
          idempotencyKeyOf(req),
          req.body,
          ctx(req),
        ),
      ),
  );
};

/**
 * Mounted at `/internal/orders` (service token, checked BEFORE validation; never routed by the
 * gateway; not in Swagger). For inventory (orphan sweep) and future logistics / invoice services.
 */
export const ordersInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const guard = internalAuth(token);

  app.get<{ Querystring: { ids: string } }>(
    '/status',
    { schema: { hide: true, ...statusesSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).statuses(req.query.ids.split(','))),
  );
  // D-66 search-service hydration (one REPEATABLE READ snapshot; no PII beyond district / PIN).
  app.get<{ Querystring: OrderSearchDocsQuery }>(
    '/search-docs',
    { schema: { hide: true, ...searchDocsSchema }, onRequest: [guard] },
    async (req) => ok(await req.diScope.resolve('ordersSearchRepository').page(req.query)),
  );
  // D-71 wallet-service membership backfill + referral eligibility (ids and amounts only).
  app.get<{ Querystring: LoyaltyFactsQuery }>(
    '/loyalty-facts',
    { schema: { hide: true, ...loyaltyFactsSchema }, onRequest: [guard] },
    async (req) => ok(await req.diScope.resolve('ordersSearchRepository').loyaltyFacts(req.query)),
  );
  // D-76 support-service load (tickets per 100 orders): GMV orders placed between two India days.
  app.get<{ Querystring: StatsRange }>(
    '/metrics/order-count',
    { schema: { hide: true, ...salesReportSchema }, onRequest: [guard] },
    async (req) =>
      ok({ orders: await req.diScope.resolve('ordersMetricsService').orderCount(req.query) }),
  );
  // D-79 P10 vendor-service territory off-take: farm id + delivery district only.
  app.post<{ Body: { ids: string[] } }>(
    '/geo',
    { schema: { hide: true, ...orderGeoSchema }, onRequest: [guard] },
    async (req) => ok(await req.diScope.resolve('ordersSearchRepository').geo(req.body.ids)),
  );
  // D-80 P8 logistics trip costing (margin report): delivery fee + tier, no PII.
  app.post<{ Body: { ids: string[] } }>(
    '/delivery-fees',
    { schema: { hide: true, ...deliveryFeesSchema }, onRequest: [guard] },
    async (req) =>
      ok(await req.diScope.resolve('ordersSearchRepository').deliveryFees(req.body.ids)),
  );
  app.get<{ Params: { userId: string } }>(
    '/users/:userId/order-history',
    { schema: { hide: true, ...orderHistorySchema }, onRequest: [guard] },
    async (req) =>
      ok(await req.diScope.resolve('ordersSearchRepository').orderHistory(req.params.userId)),
  );
  app.get<{ Params: IdParams }>(
    '/:id',
    { schema: { hide: true, ...orderIdSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).getInternal(req.params.id)),
  );
  // D-63 vet-service: an auto-repeat cycle order (explicit lines; idempotent per cycle key).
  app.post<{ Body: DirectOrderInput }>(
    '/direct',
    { schema: { hide: true, ...directOrderSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).placeDirect(req.body, ctx(req))),
  );
  // D-79 P9 call-service assisted order: the checkout price (list → membership → offers) of explicit lines.
  app.post<{
    Body: {
      userId: string;
      farmId: string;
      addressId?: string;
      lines: { variantId: string; qty: number }[];
    };
  }>('/quote', { schema: { hide: true, ...directQuoteSchema }, onRequest: [guard] }, async (req) =>
    ok(await svc(req).quoteDirect(req.body)),
  );
  // D-63: stop an unpaid cycle order; refund a prescription line that may not ship.
  app.post<{ Params: IdParams; Body: { userId: string; reasonCode: string } }>(
    '/:id/cancel-unpaid',
    { schema: { hide: true, ...cancelUnpaidSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).cancelUnpaid(req.params.id, req.body, ctx(req))),
  );
  app.post<{
    Params: IdParams;
    Body: { lines: { variantId: string; qty: number }[]; sourceRef: string; reasonCode: string };
  }>(
    '/:id/rx-line-cancel',
    { schema: { hide: true, ...rxLineCancelSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).cancelRxLine(req.params.id, req.body, ctx(req))),
  );
  // F1 / D-57 (warehouse-service): orders per status, fulfilment facts, compliance rejection.
  app.get('/counts', { schema: { hide: true }, onRequest: [guard] }, async (req) =>
    ok(await svc(req).counts()),
  );
  app.get<{ Params: IdParams }>(
    '/:id/fulfilment-facts',
    { schema: { hide: true, ...orderIdSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).fulfilmentFacts(req.params.id)),
  );
  // D-61: invoice BEFORE gate-out (the warehouse dispatches only after this answers 200, then
  // re-checks `linesHash` under its shipment row lock). Idempotent per shipment + lines.
  app.post<{
    Params: { id: string; shipmentId: string };
    Body: Omit<ShipmentRequest, 'shipmentId'> & { linesHash: string; by: string | null };
  }>(
    '/:id/shipments/:shipmentId/invoice',
    { schema: { hide: true, ...shipmentInvoiceSchema }, onRequest: [guard] },
    async (req) => {
      const { lines, linesHash: theirs, by, shipFrom } = req.body;
      const ours = linesHash(lines);
      if (ours !== theirs)
        throw new ConflictError('Lines hash mismatch', {
          details: { reason: 'LINES_HASH_MISMATCH', expected: ours },
        });
      const d = await svc(req).issueShipmentInvoice(
        req.params.id,
        {
          shipmentId: req.params.shipmentId,
          lines,
          ...(shipFrom === undefined ? {} : { shipFrom }),
        },
        by,
      );
      // D-84 gate: a B2B invoice may need its IRN before the goods leave.
      const tax = await req.diScope.resolve('invoicesRepository').irnFacts(d.id);
      return ok({
        docId: d.id,
        docNo: d.docNo,
        docType: d.docType,
        grandTotalPaise: Number(d.grandTotalPaise),
        grandTotal: fromPaise(Number(d.grandTotalPaise)),
        issuedAt: d.issuedAt,
        linesHash: d.linesHash ?? ours,
        replayed: d.replayed,
        voidedDocNo: d.voidedDocNo ?? null,
        buyerGstin: tax?.buyerGstin ?? null,
        irn: tax?.irn ?? null,
      });
    },
  );
  // D-84 month end: void only (the warehouse issues a new invoice when the goods leave).
  app.post<{
    Params: { id: string; shipmentId: string };
    Body: { month: string; reason: string; by: string | null };
  }>(
    '/:id/shipments/:shipmentId/invoice/void',
    { schema: { hide: true, ...shipmentVoidSchema }, onRequest: [guard] },
    async (req) =>
      ok(await svc(req).voidShipmentInvoice(req.params.id, req.params.shipmentId, req.body)),
  );
  // D-84 IRN of the active invoice: read (documents page) and typed in by the warehouse.
  app.get<{ Params: { id: string; shipmentId: string } }>(
    '/:id/shipments/:shipmentId/invoice/irn',
    { schema: { hide: true, ...shipmentPdfSchema }, onRequest: [guard] },
    async (req) =>
      ok(await req.diScope.resolve('eInvoices').ofShipment(req.params.id, req.params.shipmentId)),
  );
  app.post<{ Params: { id: string; shipmentId: string }; Body: EnteredIrn & { by: string } }>(
    '/:id/shipments/:shipmentId/invoice/irn',
    { schema: { hide: true, ...shipmentIrnSchema }, onRequest: [guard] },
    async (req) => {
      const { by, ...irn } = req.body;
      const actor = { userId: by, ip: req.ip, requestId: req.id };
      return ok(
        await req.diScope
          .resolve('eInvoices')
          .enterForShipment(actor, req.params.id, req.params.shipmentId, irn),
      );
    },
  );
  // D-61 warehouse print: the active invoice PDF of one shipment (the warehouse checked scope).
  app.get<{ Params: { id: string; shipmentId: string } }>(
    '/:id/invoices/by-shipment/:shipmentId/pdf',
    { schema: { hide: true, ...shipmentPdfSchema }, onRequest: [guard] },
    async (req, reply) => {
      const pdf = await req.diScope
        .resolve('invoicesService')
        .shipmentPdf(req.params.id, req.params.shipmentId);
      return reply
        .header('content-type', 'application/pdf')
        .header('content-disposition', `attachment; filename="${pdf.fileName}"`)
        .header('x-document-no', pdf.docNo)
        .header('cache-control', 'private, no-store')
        .send(pdf.file);
    },
  );
  app.post<{
    Params: IdParams;
    Body: { shipmentId: string; lines: { lineNo: number; qty: number }[] };
  }>(
    '/:id/shortage-refund',
    { schema: { hide: true, ...shortageRefundSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).shortageRefund(req.params.id, req.body, ctx(req))),
  );
  app.post<{
    Params: IdParams;
    Body: {
      lines: { variantId: string; qty: number }[];
      reasonCode: string;
      note: string;
      by?: string | null;
    };
  }>(
    '/:id/cancel-lines',
    { schema: { hide: true, ...cancelLinesSchema }, onRequest: [guard] },
    async (req) => {
      const row = await req.diScope
        .resolve('orderCancelService')
        .cancel(
          req.params.id,
          { lines: req.body.lines, reasonCode: req.body.reasonCode, note: req.body.note },
          { type: 'SERVICE', id: req.body.by ?? null },
          { ctx: ctx(req) },
        );
      return ok({ orderId: row.id, status: row.status });
    },
  );
  app.patch<{ Params: IdParams; Body: DeliveryInput & { by: string } }>(
    '/:id/delivery',
    { schema: { hide: true, ...internalDeliverySchema }, onRequest: [guard] },
    async (req) => {
      const { by, ...input } = req.body;
      return ok(
        await req.diScope
          .resolve('ordersAdminService')
          .updateDelivery(
            { userId: by, ip: req.ip, requestId: req.id },
            req.params.id,
            input,
            ctx(req),
          ),
      );
    },
  );
  app.post<{ Params: IdParams; Body: { reason: string } }>(
    '/:id/compliance-reject',
    { schema: { hide: true, ...complianceRejectSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).complianceReject(req.params.id, req.body.reason, ctx(req))),
  );
};
