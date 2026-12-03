import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ExceptionsRepository } from './exceptions.repository.js';
import { exceptionsRoutes } from './exceptions.routes.js';
import { ExceptionsService } from './exceptions.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    exceptionsRepository: ExceptionsRepository;
    exceptionsService: ExceptionsService;
  }
}

/** Control-tower exceptions: warehouse panel `/logistics/exceptions` (scoped). */
export const exceptionsModule = defineModule({
  name: 'exceptions',
  prefix: '/logistics',
  register: (container) => {
    container.register({
      exceptionsRepository: asClass(ExceptionsRepository).singleton(),
      exceptionsService: asClass(ExceptionsService).singleton(),
    });
  },
  routes: exceptionsRoutes('panel'),
});

/** Admin panel `/admin/logistics/exceptions` (GLOBAL), same handlers. */
export const exceptionsAdminModule = defineModule({
  name: 'exceptions-admin',
  prefix: '/admin/logistics',
  routes: exceptionsRoutes('admin'),
});
