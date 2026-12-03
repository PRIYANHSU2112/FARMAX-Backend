import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { VisitsRepository } from './visits.repository.js';
import { driverVisitsRoutes, visitsRoutes } from './visits.routes.js';
import { VisitsService } from './visits.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    visitsRepository: VisitsRepository;
    visitsService: VisitsService;
  }
}

/** Driver app delivery stepper `/driver-app/stops/:shipmentId/*`. */
export const driverVisitsModule = defineModule({
  name: 'driver-app-visits',
  prefix: '/driver-app',
  register: (container) => {
    container.register({
      visitsRepository: asClass(VisitsRepository).singleton(),
      visitsService: asClass(VisitsService).singleton(),
    });
  },
  routes: driverVisitsRoutes,
});

/** LOG on the warehouse panel `/logistics/visits|stops|live` (scoped). */
export const visitsModule = defineModule({
  name: 'visits',
  prefix: '/logistics',
  routes: visitsRoutes('panel'),
});

/** Admin panel `/admin/logistics/…` (GLOBAL), same handlers. */
export const visitsAdminModule = defineModule({
  name: 'visits-admin',
  prefix: '/admin/logistics',
  routes: visitsRoutes('admin'),
});
