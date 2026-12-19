import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { createRoutingEventHandlers } from './routing.events.js';
import { DeliveryCostRepository, RoutingRepository } from './routing.repository.js';
import { routingRoutes } from './routing.routes.js';
import { RoutingService } from './routing.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    routingRepository: RoutingRepository;
    routingService: RoutingService;
    deliveryCostRepository: DeliveryCostRepository;
    routingEventHandlers: EventHandlerMap;
  }
}

/** D-57b W3.12 routing rules: warehouse panel `/wms/routing/*` (reads + simulation). */
export const routingModule = defineModule({
  name: 'routing',
  prefix: '/wms',
  register: (container) => {
    container.register({
      routingRepository: asClass(RoutingRepository).singleton(),
      routingService: asClass(RoutingService).singleton(),
      deliveryCostRepository: asClass(DeliveryCostRepository).singleton(),
      routingEventHandlers: asFunction(createRoutingEventHandlers).singleton(),
    });
  },
  routes: routingRoutes('panel'),
});

/** Admin panel: same reads + every rule / fallback / throttle write (GLOBAL `routing.manage`). */
export const routingAdminModule = defineModule({
  name: 'routing-admin',
  prefix: '/admin/wms',
  routes: routingRoutes('admin'),
});
