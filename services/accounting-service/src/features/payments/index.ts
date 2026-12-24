import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { PaymentsRepository } from './payments.repository.js';
import { paymentsRoutes } from './payments.routes.js';
import { PaymentsService } from './payments.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    paymentsRepository: PaymentsRepository;
    paymentsService: PaymentsService;
  }
}

export { BILLS, UTR } from './payments.routes.js';
export { itemLegs } from './payments.service.js';

/** Payments made by hand for approved bills. */
export const paymentsModule = defineModule({
  name: 'payments',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({
      paymentsRepository: asClass(PaymentsRepository).singleton(),
      paymentsService: asClass(PaymentsService).singleton(),
    });
  },
  routes: paymentsRoutes,
});
