import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { closingRoutes } from './closing.routes.js';
import { ClosingService } from './closing.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    closingService: ClosingService;
  }
}

/** Driver app end of shift (sheet, returns, end) + deferred trip completion. */
export const closingModule = defineModule({
  name: 'closing',
  prefix: '/driver-app',
  register: (container) => {
    container.register({ closingService: asClass(ClosingService).singleton() });
  },
  routes: closingRoutes,
});
