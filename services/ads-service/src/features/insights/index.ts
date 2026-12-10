// Public API of the insights feature (admin stats, Ad Results, Ad Revenue, Ad Health, day counters).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { InsightsRepository } from './insights.repository.js';
import { insightsAdminRoutes } from './insights.routes.js';
import { InsightsService } from './insights.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    insightsRepository: InsightsRepository;
    insightsService: InsightsService;
  }
}

export const insightsModule = defineModule({
  name: 'insights',
  prefix: '/admin/ads',
  register: (container) => {
    container.register({
      insightsRepository: asClass(InsightsRepository).singleton(),
      insightsService: asClass(InsightsService).singleton(),
    });
  },
  routes: insightsAdminRoutes,
});

export { ADMIN_ADS_INSIGHTS_TAG } from './insights.docs.js';
