// Public API of the serving feature (farmer-app ads, pack read model, serving conditions).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ServingRepository } from './serving.repository.js';
import { servingRoutes } from './serving.routes.js';
import { ServingService } from './serving.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    servingRepository: ServingRepository;
    servingService: ServingService;
  }
}

export const servingModule = defineModule({
  name: 'serving',
  register: (container) => {
    container.register({
      servingRepository: asClass(ServingRepository).singleton(),
      servingService: asClass(ServingService).singleton(),
    });
  },
  prefix: '/ads',
  routes: servingRoutes,
});

export { FARMER_ADS_TAG } from './serving.docs.js';
export { FREQUENCY_TTL_SECONDS } from './serving.service.js';
