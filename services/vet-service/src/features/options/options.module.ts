import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { OptionsRepository } from './options.repository.js';
import { optionsRoutes } from './options.routes.js';
import { OptionsService } from './options.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    optionsRepository: OptionsRepository;
    optionsService: OptionsService;
  }
}

/** Admin `/admin/vet/options`: chip and tag lists. */
export const optionsModule = defineModule({
  name: 'options',
  prefix: '/admin/vet',
  register: (container) => {
    container.register({
      optionsRepository: asClass(OptionsRepository).singleton(),
      optionsService: asClass(OptionsService).singleton(),
    });
  },
  routes: optionsRoutes,
});
