import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { metricsRoutes } from './metrics.routes.js';
import { MetricsService } from './metrics.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    metricsService: MetricsService;
  }
}

/** D-76 admin metrics: cold chain and driver pay (`/v1/admin/logistics/metrics/*`). */
export const metricsModule = defineModule({
  name: 'metrics',
  prefix: '/admin/logistics/metrics',
  register: (container) => {
    container.register({ metricsService: asClass(MetricsService).singleton() });
  },
  routes: metricsRoutes,
});
