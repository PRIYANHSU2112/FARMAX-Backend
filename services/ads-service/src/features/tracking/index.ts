// Public API of the tracking feature (app ad events, delivery, attribution, leads, retention).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { TrackingRepository } from './tracking.repository.js';
import { trackingRoutes } from './tracking.routes.js';
import { TrackingService } from './tracking.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    trackingRepository: TrackingRepository;
    trackingService: TrackingService;
  }
}

export const trackingModule = defineModule({
  name: 'tracking',
  prefix: '/ads',
  register: (container) => {
    container.register({
      trackingRepository: asClass(TrackingRepository).singleton(),
      trackingService: asClass(TrackingService).singleton(),
    });
  },
  routes: trackingRoutes,
});

export type {
  DeliveryRow,
  DeliveryTotals,
  OutcomeRow,
  ReportKey,
  ReportScope,
} from './tracking.repository.js';
