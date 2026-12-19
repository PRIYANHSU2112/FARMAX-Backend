import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { DeliveryRatesAdminService } from './deliveryrates.admin.js';
import { createDeliveryRatesEventHandlers } from './deliveryrates.events.js';
import { DeliveryRatesRepository } from './deliveryrates.repository.js';
import { deliveryRatesRoutes } from './deliveryrates.routes.js';
import { DeliveryRatesService } from './deliveryrates.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    deliveryRatesRepository: DeliveryRatesRepository;
    deliveryRatesService: DeliveryRatesService;
    deliveryRatesAdminService: DeliveryRatesAdminService;
    deliveryRatesEventHandlers: EventHandlerMap;
  }
}

/** D-80 delivery fee rates: read models, lanes, admin console (`/admin/logistics/delivery-rates`). */
export const deliveryRatesModule = defineModule({
  name: 'delivery-rates',
  prefix: '/admin/logistics/delivery-rates',
  register: (container) => {
    container.register({
      deliveryRatesRepository: asClass(DeliveryRatesRepository).singleton(),
      deliveryRatesService: asClass(DeliveryRatesService).singleton(),
      deliveryRatesAdminService: asClass(DeliveryRatesAdminService).singleton(),
      deliveryRatesEventHandlers: asFunction(createDeliveryRatesEventHandlers).singleton(),
    });
  },
  routes: deliveryRatesRoutes,
});
