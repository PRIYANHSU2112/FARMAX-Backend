// Public API of the payouts feature (D-67 Phase 6: RazorpayX fund accounts + payouts).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { PayoutsRepository } from './payouts.repository.js';
import { payoutsInternalRoutes } from './payouts.routes.js';
import { PayoutsService } from './payouts.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    payoutsRepository: PayoutsRepository;
    payoutsService: PayoutsService;
  }
}

export const payoutsInternalModule = defineModule({
  name: 'payouts-internal',
  prefix: '/internal/payouts',
  register: (container) => {
    container.register({
      payoutsRepository: asClass(PayoutsRepository).singleton(),
      payoutsService: asClass(PayoutsService).singleton(),
    });
  },
  routes: payoutsInternalRoutes,
});

export type { PayoutsService } from './payouts.service.js';
