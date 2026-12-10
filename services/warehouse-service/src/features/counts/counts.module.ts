import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { CountsRepository } from './counts.repository.js';
import { countsRoutes } from './counts.routes.js';
import { CountsService } from './counts.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    countsRepository: CountsRepository;
    countsService: CountsService;
  }
}

/** D-74 W13 cycle count (panel `/wms`). */
export const countsModule = defineModule({
  name: 'counts',
  prefix: '/wms',
  register: (container) => {
    container.register({
      countsRepository: asClass(CountsRepository).singleton(),
      countsService: asClass(CountsService).singleton(),
    });
  },
  routes: countsRoutes('panel'),
});

/** Same handlers for the admin panel (`/admin/wms`). */
export const countsAdminModule = defineModule({
  name: 'counts-admin',
  prefix: '/admin/wms',
  routes: countsRoutes('admin'),
});
