// Public API of the scorecard feature (D-79 P4 #108: monthly rollup, 7 measures, grade).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ScorecardRepository } from './scorecard.repository.js';
import { scorecardAdminRoutes, scorecardVendorRoutes } from './scorecard.routes.js';
import { ScorecardService } from './scorecard.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    scorecardRepository: ScorecardRepository;
    scorecardService: ScorecardService;
  }
}

export const scorecardAdminModule = defineModule({
  name: 'vendor-scorecards-admin',
  prefix: '/admin/vendors/scorecards',
  register: (container) => {
    container.register({
      scorecardRepository: asClass(ScorecardRepository).singleton(),
      scorecardService: asClass(ScorecardService).singleton(),
    });
  },
  routes: scorecardAdminRoutes,
});

export const scorecardVendorModule = defineModule({ name: 'vendor-scorecard', prefix: '/vendor/scorecard', routes: scorecardVendorRoutes });
