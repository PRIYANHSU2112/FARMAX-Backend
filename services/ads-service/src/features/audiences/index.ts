// Public API of the audiences feature (farm audience counts from farm-service, privacy floor 25).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { audiencesVendorRoutes } from './audiences.routes.js';
import { AudiencesService } from './audiences.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    audiencesService: AudiencesService;
  }
}

export const audiencesModule = defineModule({
  name: 'audiences',
  prefix: '/vendor/ads',
  register: (container) => {
    container.register({ audiencesService: asClass(AudiencesService).singleton() });
  },
  routes: audiencesVendorRoutes,
});

export { startingFare } from './audiences.service.js';
