// Public API of the reports feature (vendor overview, performance, exports, report schedules).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ReportsRepository } from './reports.repository.js';
import { reportsVendorRoutes } from './reports.routes.js';
import { ReportsService } from './reports.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    reportsRepository: ReportsRepository;
    reportsService: ReportsService;
  }
}

export const reportsModule = defineModule({
  name: 'reports',
  prefix: '/vendor/ads',
  register: (container) => {
    container.register({
      reportsRepository: asClass(ReportsRepository).singleton(),
      reportsService: asClass(ReportsService).singleton(),
    });
  },
  routes: reportsVendorRoutes,
});

export { ratio } from './reports.metrics.js';
