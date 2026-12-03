import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ShiftsRepository } from './shifts.repository.js';
import { driverShiftsRoutes, shiftsRoutes } from './shifts.routes.js';
import { ShiftsService } from './shifts.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    shiftsRepository: ShiftsRepository;
    shiftsService: ShiftsService;
  }
}

/** Driver app `/driver-app/shift/start-sheet`, `/shifts`, `/pings`. */
export const driverShiftsModule = defineModule({
  name: 'driver-app-shifts',
  prefix: '/driver-app',
  register: (container) => {
    container.register({
      shiftsRepository: asClass(ShiftsRepository).singleton(),
      shiftsService: asClass(ShiftsService).singleton(),
    });
  },
  routes: driverShiftsRoutes,
});

/** Warehouse panel `/logistics/shifts` (scoped). */
export const shiftsModule = defineModule({
  name: 'shifts',
  prefix: '/logistics',
  routes: shiftsRoutes('panel'),
});

/** Admin panel `/admin/logistics/shifts` (GLOBAL), same handlers. */
export const shiftsAdminModule = defineModule({
  name: 'shifts-admin',
  prefix: '/admin/logistics',
  routes: shiftsRoutes('admin'),
});
