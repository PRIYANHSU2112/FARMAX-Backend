// Public API of the placements feature (P1–P7, rate cards, fare engine).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { PlacementsRepository } from './placements.repository.js';
import { placementsRoutes } from './placements.routes.js';
import { PlacementsService } from './placements.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    placementsRepository: PlacementsRepository;
    placementsService: PlacementsService;
  }
}

export const placementsModule = defineModule({
  name: 'placements',
  prefix: '/admin/ads',
  register: (container) => {
    container.register({
      placementsRepository: asClass(PlacementsRepository).singleton(),
      placementsService: asClass(PlacementsService).singleton(),
    });
  },
  routes: placementsRoutes,
});

export { ADMIN_ADS_SETUP_TAG } from './placements.docs.js';
export type { PlacementsService } from './placements.service.js';
export {
  ADS_SAC,
  type DayFare,
  type TaxSplit,
  dayFare,
  reachBase,
  seasonOf,
  taxFor,
} from './placements.rules.js';
export {
  PLACEMENT_CODES,
  PRICED_CODES,
  type PlacementCode,
  type PricedCode,
  type RateCardConfig,
} from './placements.types.js';
