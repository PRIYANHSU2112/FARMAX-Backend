import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { NudgesRepository } from './nudges.repository.js';
import { nudgesRoutes } from './nudges.routes.js';
import { NudgesService } from './nudges.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    nudgesRepository: NudgesRepository;
    nudgesService: NudgesService;
  }
}

/** Farmer `/vet`: reminder pop-up (screen 19). */
export const nudgesModule = defineModule({
  name: 'nudges',
  prefix: '/vet',
  register: (container) => {
    container.register({
      nudgesRepository: asClass(NudgesRepository).singleton(),
      nudgesService: asClass(NudgesService).singleton(),
    });
  },
  routes: nudgesRoutes,
});
