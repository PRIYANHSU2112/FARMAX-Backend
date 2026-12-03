import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { projectionsRoutes } from './projections.routes.js';
import { ProjectionsService } from './projections.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    projectionsService: ProjectionsService;
  }
}

/** Fleet projections resync: admin panel `/admin/logistics/projections/resync` (GLOBAL). */
export const projectionsModule = defineModule({
  name: 'projections',
  prefix: '/admin/logistics',
  register: (container) => {
    container.register({ projectionsService: asClass(ProjectionsService).singleton() });
  },
  routes: projectionsRoutes,
});
