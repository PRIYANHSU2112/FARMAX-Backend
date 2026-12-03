import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { deliveriesRoutes } from './deliveries.routes.js';
import { DeliveriesService } from './deliveries.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    deliveriesService: DeliveriesService;
  }
}

/** Driver app "My deliveries" + Scan (read through warehouse-service). */
export const deliveriesModule = defineModule({
  name: 'deliveries',
  prefix: '/driver-app',
  register: (container) => {
    container.register({ deliveriesService: asClass(DeliveriesService).singleton() });
  },
  routes: deliveriesRoutes,
});
