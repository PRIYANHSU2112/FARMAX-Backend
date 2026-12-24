// Public API of the settlements feature (D-84: what the gateway paid into the bank account).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { SettlementsRepository } from './settlements.repository.js';
import { settlementsInternalRoutes } from './settlements.routes.js';
import { SettlementsService } from './settlements.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    settlementsRepository: SettlementsRepository;
    settlementsService: SettlementsService;
  }
}

export const settlementsInternalModule = defineModule({
  name: 'settlements-internal',
  prefix: '/internal/payments/settlements',
  register: (container) => {
    container.register({
      settlementsRepository: asClass(SettlementsRepository).singleton(),
      settlementsService: asClass(SettlementsService).singleton(),
    });
  },
  routes: settlementsInternalRoutes,
});
