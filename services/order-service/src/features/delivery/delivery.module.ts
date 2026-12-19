import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { createDeliveryEventHandlers } from './delivery.events.js';
import { DeliveryRepository } from './delivery.repository.js';
import { deliveryRoutes } from './delivery.routes.js';
import { DeliveryService } from './delivery.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    deliveryRepository: DeliveryRepository;
    deliveryService: DeliveryService;
    deliveryEventHandlers: EventHandlerMap;
  }
}

/** D-80 delivery fee read models (logistics rates + lanes) and the public delivery check. */
export const deliveryModule = defineModule({
  name: 'delivery',
  prefix: '/delivery',
  register: (container) => {
    container.register({
      deliveryRepository: asClass(DeliveryRepository).singleton(),
      deliveryService: asClass(DeliveryService).singleton(),
      deliveryEventHandlers: asFunction(createDeliveryEventHandlers).singleton(),
    });
  },
  routes: deliveryRoutes,
});
