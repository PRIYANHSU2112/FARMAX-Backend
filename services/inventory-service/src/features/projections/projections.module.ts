import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { createProjectionEventHandlers } from './projections.events.js';
import { DeliveryCostRepository, ProjectionsRepository } from './projections.repository.js';
import { ProjectionsService } from './projections.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    projectionsRepository: ProjectionsRepository;
    projectionsService: ProjectionsService;
    deliveryCostRepository: DeliveryCostRepository;
    projectionEventHandlers: EventHandlerMap;
  }
}

/** Product-variant and delivery-cost read models (no routes). */
export const projectionsModule = defineModule({
  name: 'projections',
  register: (container) => {
    container.register({
      projectionsRepository: asClass(ProjectionsRepository).singleton(),
      projectionsService: asClass(ProjectionsService).singleton(),
      deliveryCostRepository: asClass(DeliveryCostRepository).singleton(),
      projectionEventHandlers: asFunction(createProjectionEventHandlers).singleton(),
    });
  },
});
