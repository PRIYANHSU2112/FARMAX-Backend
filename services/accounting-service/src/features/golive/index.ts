import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { goLiveRoutes } from './golive.routes.js';
import { GoLiveService } from './golive.service.js';
import { OpeningService } from './opening.service.js';
import { TieOutsService } from './tieouts.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    openingService: OpeningService;
    tieOutsService: TieOutsService;
    goLiveService: GoLiveService;
  }
}

/** Opening balances from the test books, the tie-outs, and the switch to the live books. */
export const goLiveModule = defineModule({
  name: 'golive',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({
      openingService: asClass(OpeningService).singleton(),
      tieOutsService: asClass(TieOutsService).singleton(),
      goLiveService: asClass(GoLiveService).singleton(),
    });
  },
  routes: goLiveRoutes,
});
