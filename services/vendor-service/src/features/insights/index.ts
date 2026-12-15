// Public API of the insights feature (D-79 P10 #15 search, #36 home, #91–97 demand, #101–107 reports).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { DemandService } from './insights.demand.js';
import { HomeService } from './insights.home.js';
import { ReportsService } from './insights.reports.js';
import { InsightsRepository } from './insights.repository.js';
import { insightsVendorRoutes } from './insights.routes.js';

declare module '@fastify/awilix' {
  interface Cradle {
    insightsRepository: InsightsRepository;
    demandService: DemandService;
    reportsService: ReportsService;
    homeService: HomeService;
  }
}

export const insightsVendorModule = defineModule({
  name: 'vendor-insights',
  prefix: '/vendor',
  register: (container) => {
    container.register({
      insightsRepository: asClass(InsightsRepository).singleton(),
      demandService: asClass(DemandService).singleton(),
      reportsService: asClass(ReportsService).singleton(),
      homeService: asClass(HomeService).singleton(),
    });
  },
  routes: insightsVendorRoutes,
});
