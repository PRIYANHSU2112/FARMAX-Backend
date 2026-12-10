import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import type { VerifyInput } from '../../adapters/payment-client.js';
import { admin, adminWrite, vendor, vendorOf } from '../../middleware/guards.js';
import { requireIdempotencyKey, sendIdempotent } from '../../middleware/idempotency.js';
import { staffActorOf } from '../audit/index.js';
import type { PricedCode } from '../placements/index.js';
import { BOOKING_DOCS } from './bookings.docs.js';
import { toBookingView } from './bookings.service.js';
import type {
  BookingListQuery,
  CreateBookingInput,
  PayMethod,
  UpdateBookingInput,
} from './bookings.types.js';
import {
  adminListBookingsSchema,
  bookingIdSchema,
  calendarSchema,
  createBookingSchema,
  listBookingsSchema,
  pageSchema,
  paySchema,
  quoteSchema,
  daysSchema,
  resubmitSchema,
  servingControlSchema,
  updateBookingSchema,
  verifySchema,
} from './bookings.validation.js';

interface Id {
  Params: { id: string };
}
interface Page {
  cursor?: string;
  limit: number;
}
const svc = (req: FastifyRequest) => req.diScope.resolve('bookingsService');
const life = (req: FastifyRequest) => req.diScope.resolve('bookingsLifecycle');
const view = vendor('vendor_ads.view');
const manage = vendor('vendor_ads.manage');
const pay = [...manage, requireIdempotencyKey];

/** Mounted at `/vendor/ads` (gateway `/v1/vendor/ads`): the six booking steps. */
export const bookingsVendorRoutes: FastifyPluginAsync = async (app) => {
  app.get('/objectives', { schema: routeDocs(BOOKING_DOCS.objectives), preHandler: view }, () =>
    ok(app.diContainer.resolve('bookingsService').objectives()),
  );
  app.get<{ Querystring: Page }>(
    '/eligible-products',
    { schema: { ...pageSchema, ...routeDocs(BOOKING_DOCS.eligibleProducts) }, preHandler: view },
    async (req) =>
      paginated(await svc(req).eligibleProducts(vendorOf(req).advertiserId, req.query)),
  );
  app.get(
    '/placements',
    { schema: routeDocs(BOOKING_DOCS.placements), preHandler: view },
    async (req) => ok(await svc(req).placements()),
  );
  app.get<{ Params: { code: PricedCode }; Querystring: { month: string; bookingId: string } }>(
    '/placements/:code/calendar',
    { schema: { ...calendarSchema, ...routeDocs(BOOKING_DOCS.calendar) }, preHandler: view },
    async (req) =>
      ok(
        await svc(req).calendar(
          vendorOf(req),
          req.params.code,
          req.query.month,
          req.query.bookingId,
        ),
      ),
  );
  app.post<{ Body: { bookingId: string; placementCode?: PricedCode; days?: string[] } }>(
    '/fare-quote',
    { schema: { ...quoteSchema, ...routeDocs(BOOKING_DOCS.quote) }, preHandler: view },
    async (req) => ok(await svc(req).quote(vendorOf(req), req.body)),
  );

  app.post<{ Body: CreateBookingInput }>(
    '/bookings',
    { schema: { ...createBookingSchema, ...routeDocs(BOOKING_DOCS.create) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'booking.create', 201, () =>
        svc(req).create(vendorOf(req), req.body),
      ),
  );
  app.get<{ Querystring: BookingListQuery }>(
    '/bookings',
    { schema: { ...listBookingsSchema, ...routeDocs(BOOKING_DOCS.list) }, preHandler: view },
    async (req) =>
      paginated(await svc(req).list({ ...req.query, advertiserId: vendorOf(req).advertiserId })),
  );
  app.get<Id>(
    '/bookings/:id',
    { schema: { ...bookingIdSchema, ...routeDocs(BOOKING_DOCS.get) }, preHandler: view },
    async (req) => ok(await svc(req).detail(req.params.id, vendorOf(req).advertiserId)),
  );
  app.patch<Id & { Body: UpdateBookingInput }>(
    '/bookings/:id',
    { schema: { ...updateBookingSchema, ...routeDocs(BOOKING_DOCS.update) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'booking.update', 200, () =>
        svc(req).update(vendorOf(req), req.params.id, req.body),
      ),
  );
  app.delete<Id>(
    '/bookings/:id',
    { schema: { ...bookingIdSchema, ...routeDocs(BOOKING_DOCS.remove) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'booking.delete', 200, async () => {
        await svc(req).remove(vendorOf(req), req.params.id);
        return { deleted: true };
      }),
  );
  app.post<Id>(
    '/bookings/:id/hold',
    { schema: { ...bookingIdSchema, ...routeDocs(BOOKING_DOCS.hold) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'booking.hold', 200, () =>
        svc(req).hold(vendorOf(req), req.params.id),
      ),
  );
  app.post<Id>(
    '/bookings/:id/release',
    { schema: { ...bookingIdSchema, ...routeDocs(BOOKING_DOCS.release) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'booking.release', 200, () =>
        svc(req).release(vendorOf(req), req.params.id),
      ),
  );
  app.post<Id & { Body: { creativeId?: string } }>(
    '/bookings/:id/resubmit',
    { schema: { ...resubmitSchema, ...routeDocs(BOOKING_DOCS.resubmit) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'booking.resubmit', 200, () =>
        svc(req).resubmit(vendorOf(req), req.params.id, req.body),
      ),
  );
  app.get<Id>(
    '/bookings/:id/destinations',
    { schema: { ...bookingIdSchema, ...routeDocs(BOOKING_DOCS.destinations) }, preHandler: view },
    async (req) => ok(await svc(req).destinations(vendorOf(req), req.params.id)),
  );
  app.get<Id>(
    '/bookings/:id/review',
    { schema: { ...bookingIdSchema, ...routeDocs(BOOKING_DOCS.review) }, preHandler: view },
    async (req) => ok(await svc(req).review(vendorOf(req), req.params.id)),
  );
  app.post<Id & { Body: { method: PayMethod } }>(
    '/bookings/:id/pay',
    { schema: { ...paySchema, ...routeDocs(BOOKING_DOCS.pay) }, preHandler: pay },
    (req, reply) =>
      sendIdempotent(req, reply, 'booking.pay', 200, () =>
        svc(req).pay(vendorOf(req), req.params.id, req.body.method),
      ),
  );
  app.post<Id & { Body: VerifyInput }>(
    '/bookings/:id/pay/verify',
    { schema: { ...verifySchema, ...routeDocs(BOOKING_DOCS.verify) }, preHandler: pay },
    (req, reply) =>
      sendIdempotent(req, reply, 'booking.verify', 200, () =>
        svc(req).verify(vendorOf(req), req.params.id, req.body),
      ),
  );
  app.get<Id>(
    '/bookings/:id/refund-quote',
    { schema: { ...bookingIdSchema, ...routeDocs(BOOKING_DOCS.refundQuote) }, preHandler: view },
    async (req) => ok(await life(req).refundQuote(vendorOf(req), req.params.id)),
  );
  app.post<Id>(
    '/bookings/:id/cancel',
    { schema: { ...bookingIdSchema, ...routeDocs(BOOKING_DOCS.cancel) }, preHandler: pay },
    (req, reply) =>
      sendIdempotent(req, reply, 'booking.cancel', 200, () =>
        life(req).cancel(vendorOf(req), req.params.id),
      ),
  );
  app.post<Id & { Body: { days: string[] } }>(
    '/bookings/:id/change-dates',
    { schema: { ...daysSchema, ...routeDocs(BOOKING_DOCS.changeDates) }, preHandler: pay },
    (req, reply) =>
      sendIdempotent(req, reply, 'booking.change-dates', 200, () =>
        life(req).changeDates(vendorOf(req), req.params.id, req.body.days),
      ),
  );
  app.post<Id & { Body: { days: string[] } }>(
    '/bookings/:id/make-good',
    { schema: { ...daysSchema, ...routeDocs(BOOKING_DOCS.makeGood) }, preHandler: pay },
    (req, reply) =>
      sendIdempotent(req, reply, 'booking.make-good', 200, () =>
        life(req).makeGood(vendorOf(req), req.params.id, req.body.days),
      ),
  );
  app.get<{ Querystring: Page }>(
    '/campaigns',
    { schema: { ...pageSchema, ...routeDocs(BOOKING_DOCS.campaigns) }, preHandler: view },
    async (req) => paginated(await svc(req).campaigns(vendorOf(req).advertiserId, req.query)),
  );
  app.get<Id>(
    '/campaigns/:id',
    { schema: { ...bookingIdSchema, ...routeDocs(BOOKING_DOCS.campaign) }, preHandler: view },
    async (req) => ok(await svc(req).campaign(vendorOf(req).advertiserId, req.params.id)),
  );
};

/** Mounted at `/admin/ads/bookings`. Staff. */
export const bookingsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: BookingListQuery }>(
    '/',
    {
      schema: { ...adminListBookingsSchema, ...routeDocs(BOOKING_DOCS.adminList) },
      preHandler: admin('ads.view'),
    },
    async (req) => paginated(await svc(req).list(req.query)),
  );
  app.get<Id>(
    '/:id',
    {
      schema: { ...bookingIdSchema, ...routeDocs(BOOKING_DOCS.adminGet) },
      preHandler: admin('ads.view'),
    },
    async (req) => ok(await svc(req).detail(req.params.id)),
  );
  for (const [action, docs] of [
    ['pause', BOOKING_DOCS.adminPause],
    ['resume', BOOKING_DOCS.adminResume],
  ] as const)
    app.post<Id & { Body: { reason: string } }>(
      `/:id/${action}`,
      {
        schema: { ...servingControlSchema, ...routeDocs(docs) },
        preHandler: adminWrite('ads.authorize'),
      },
      (req, reply) =>
        sendIdempotent(req, reply, `booking.${action}`, 200, async () =>
          toBookingView(
            await req.diScope
              .resolve('servingService')
              [action](staffActorOf(req), req.params.id, req.body.reason),
          ),
        ),
    );
};
