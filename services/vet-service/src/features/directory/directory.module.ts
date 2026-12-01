import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { DirectoryRepository } from './directory.repository.js';
import { directoryRoutes } from './directory.routes.js';
import { DirectoryService } from './directory.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    directoryRepository: DirectoryRepository;
    directoryService: DirectoryService;
  }
}

/** Farmer app `/vet`: what farmers browse (home, vets, details, slots, favourites). */
export const directoryModule = defineModule({
  name: 'directory',
  prefix: '/vet',
  register: (container) => {
    container.register({
      directoryRepository: asClass(DirectoryRepository).singleton(),
      directoryService: asClass(DirectoryService).singleton(),
    });
  },
  routes: directoryRoutes,
});
