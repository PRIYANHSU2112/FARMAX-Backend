import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { createDriversEventHandlers } from './drivers.events.js';
import { DriversRepository } from './drivers.repository.js';
import { driverAppRoutes, driversRoutes } from './drivers.routes.js';
import { DriversService } from './drivers.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    driversRepository: DriversRepository;
    driversService: DriversService;
    driversEventHandlers: EventHandlerMap;
  }
}

/** Driver app: own profile, photo, consent (`/driver-app`). */
export const driverAppModule = defineModule({
  name: 'driver-app-profile',
  prefix: '/driver-app',
  register: (container) => {
    container.register({
      driversRepository: asClass(DriversRepository).singleton(),
      driversService: asClass(DriversService).singleton(),
      driversEventHandlers: asFunction(createDriversEventHandlers).singleton(),
    });
  },
  routes: driverAppRoutes,
});

/** Warehouse panel `/logistics/drivers|vehicles` (scoped). */
export const driversModule = defineModule({
  name: 'drivers',
  prefix: '/logistics',
  routes: driversRoutes('panel'),
});

/** Admin panel `/admin/logistics/drivers|vehicles` (GLOBAL), same handlers. */
export const driversAdminModule = defineModule({
  name: 'drivers-admin',
  prefix: '/admin/logistics',
  routes: driversRoutes('admin'),
});
