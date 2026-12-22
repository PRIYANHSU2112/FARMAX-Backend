import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { VetappRepository } from './vetapp.repository.js';
import { vetappRoutes } from './vetapp.routes.js';
import { VetappService } from './vetapp.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    vetappRepository: VetappRepository;
    vetappService: VetappService;
  }
}

/** `/vet/doctor` (D-81): FarmX Vet app screen reads. */
export const vetappModule = defineModule({
  name: 'vetapp',
  prefix: '/vet/doctor',
  register: (container) => {
    container.register({
      vetappRepository: asClass(VetappRepository).singleton(),
      vetappService: asClass(VetappService).singleton(),
    });
  },
  routes: vetappRoutes,
});
