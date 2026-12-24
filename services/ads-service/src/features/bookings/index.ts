// Public API of the bookings feature (drafts, seat holds, pay, the booking state machine).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { BookingsLifecycle } from './bookings.lifecycle.js';
import { BookingsRepository } from './bookings.repository.js';
import { bookingsAdminRoutes, bookingsVendorRoutes } from './bookings.routes.js';
import { BookingsService } from './bookings.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    bookingsRepository: BookingsRepository;
    bookingsService: BookingsService;
    bookingsLifecycle: BookingsLifecycle;
  }
}

export const bookingsModule = defineModule({
  name: 'bookings',
  prefix: '/vendor/ads',
  register: (container) => {
    container.register({
      bookingsRepository: asClass(BookingsRepository).singleton(),
      bookingsService: asClass(BookingsService).singleton(),
      bookingsLifecycle: asClass(BookingsLifecycle).singleton(),
    });
  },
  routes: bookingsVendorRoutes,
});

export const bookingsAdminModule = defineModule({
  name: 'bookings-admin',
  prefix: '/admin/ads/bookings',
  routes: bookingsAdminRoutes,
});

export type { BookingRow, InsightFilter, SpendRow } from './bookings.repository.js';
export { TRANSITIONS, gateOf, scopeKeyOf, toBookingView } from './bookings.service.js';
export { type RefundParts, refundParts, taxBackOf } from './bookings.pricing.js';
export { PAUSE_CAUSES, type PauseCause, SYSTEM_CAUSES } from './bookings.downtime.js';
export { GATE_STATUS, type AudienceInput, type BookingView, type Gate } from './bookings.types.js';
export { AUDIENCE } from './bookings.validation.js';
export { bookingExample, bookingSchema } from './bookings.docs.js';
