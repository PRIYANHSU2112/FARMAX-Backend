import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { createCustodyEventHandlers } from './custody.events.js';
import { CustodyRepository } from './custody.repository.js';
import { custodyRoutes, driverCustodyRoutes, driverDropRoutes } from './custody.routes.js';
import { CustodyService } from './custody.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    custodyRepository: CustodyRepository;
    custodyService: CustodyService;
    custodyEventHandlers: EventHandlerMap;
  }
}

/** Driver app pickup stepper `/driver-app/trips/:tripId/custody`. */
export const driverCustodyModule = defineModule({
  name: 'driver-app-custody',
  prefix: '/driver-app',
  register: (container) => {
    container.register({
      custodyRepository: asClass(CustodyRepository).singleton(),
      custodyService: asClass(CustodyService).singleton(),
      custodyEventHandlers: asFunction(createCustodyEventHandlers).singleton(),
    });
  },
  routes: async (app, opts) => {
    await driverCustodyRoutes(app, opts);
    await driverDropRoutes(app, opts);
  },
});

/** Supervisor queue `/logistics/custody` (scoped). */
export const custodyModule = defineModule({
  name: 'custody',
  prefix: '/logistics',
  routes: custodyRoutes('panel'),
});

/** Admin panel `/admin/logistics/custody` (GLOBAL), same handlers. */
export const custodyAdminModule = defineModule({
  name: 'custody-admin',
  prefix: '/admin/logistics',
  routes: custodyRoutes('admin'),
});
