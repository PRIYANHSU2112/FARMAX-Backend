import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { FlocksRepository } from './flocks.repository.js';
import { flocksRoutes } from './flocks.routes.js';
import { FlocksService } from './flocks.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    flocksRepository: FlocksRepository;
    flocksService: FlocksService;
  }
}

/** Farmer app `/vet`: sheds → flocks → bird-count ledger + egg log. */
export const flocksModule = defineModule({
  name: 'flocks',
  prefix: '/vet',
  register: (container) => {
    container.register({
      flocksRepository: asClass(FlocksRepository).singleton(),
      flocksService: asClass(FlocksService).singleton(),
    });
  },
  routes: flocksRoutes,
});
