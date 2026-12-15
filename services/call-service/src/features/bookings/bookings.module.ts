import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { LeadsService } from './bookings.leads.js';
import { BookingsRepository } from './bookings.repository.js';
import { bookingsRoutes, fieldRoutes, leadsInternalRoutes, vendorLeadsRoutes } from './bookings.routes.js';
import { BookingsService } from './bookings.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    bookingsRepository: BookingsRepository;
    bookingsService: BookingsService;
    leadsService: LeadsService;
  }
}

/** Schedule a Call (slots, holds, bookings) + the FarmX Sales Lead Desk. */
export const bookingsModule = defineModule({
  name: 'bookings',
  prefix: '/calls',
  register: (container) => {
    container.register({
      bookingsRepository: asClass(BookingsRepository).singleton(),
      bookingsService: asClass(BookingsService).singleton(),
      leadsService: asClass(LeadsService).singleton(),
    });
  },
  routes: bookingsRoutes,
});

/** D-79 P9 vendor portal: leads, rep availability, assisted orders. */
export const vendorLeadsModule = defineModule({ name: 'vendor-leads', prefix: '/vendor', routes: vendorLeadsRoutes });

/** D-79 P9 vendor field app (API only; no Android UI yet). */
export const fieldModule = defineModule({ name: 'field', prefix: '/field', routes: fieldRoutes });

/** D-79 P10 vendor-service home + search (service token). */
export const leadsInternalModule = defineModule({ name: 'leads-internal', prefix: '/internal/calls/vendors', routes: leadsInternalRoutes });
