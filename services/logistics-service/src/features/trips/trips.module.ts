import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { createTripsEventHandlers } from './trips.events.js';
import { TripsRepository } from './trips.repository.js';
import { tripsRoutes } from './trips.routes.js';
import { TripsService } from './trips.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    tripsRepository: TripsRepository;
    tripsService: TripsService;
    tripsEventHandlers: EventHandlerMap;
  }
}

/** Trip read copy + driver app `/driver-app/trips|route|stops/:id/navigation`. */
export const tripsModule = defineModule({
  name: 'trips',
  prefix: '/driver-app',
  register: (container) => {
    container.register({
      tripsRepository: asClass(TripsRepository).singleton(),
      tripsService: asClass(TripsService).singleton(),
      tripsEventHandlers: asFunction(createTripsEventHandlers).singleton(),
    });
  },
  routes: tripsRoutes,
});
