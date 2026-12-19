import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { DeliveryCostsRepository } from './deliverycosts.repository.js';
import { deliveryCostsRoutes } from './deliverycosts.routes.js';
import { DeliveryCostsService } from './deliverycosts.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    deliveryCostsRepository: DeliveryCostsRepository;
    deliveryCostsService: DeliveryCostsService;
  }
}

/** D-80 P8: real trip cost, delivery margin report, monthly rate suggestions. */
export const deliveryCostsModule = defineModule({
  name: 'delivery-costs',
  prefix: '/admin/logistics',
  register: (container) => {
    container.register({
      deliveryCostsRepository: asClass(DeliveryCostsRepository).singleton(),
      deliveryCostsService: asClass(DeliveryCostsService).singleton(),
    });
  },
  routes: deliveryCostsRoutes,
});
