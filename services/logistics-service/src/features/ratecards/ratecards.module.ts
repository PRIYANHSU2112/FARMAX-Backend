import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { RateCardsRepository } from './ratecards.repository.js';
import { rateCardsRoutes } from './ratecards.routes.js';
import { RateCardsService } from './ratecards.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    rateCardsRepository: RateCardsRepository;
    rateCardsService: RateCardsService;
  }
}

/** Driver rate cards, admin panel only (`/admin/logistics/rate-cards`, GLOBAL). */
export const rateCardsModule = defineModule({
  name: 'rate-cards',
  prefix: '/admin/logistics',
  register: (container) => {
    container.register({
      rateCardsRepository: asClass(RateCardsRepository).singleton(),
      rateCardsService: asClass(RateCardsService).singleton(),
    });
  },
  routes: rateCardsRoutes,
});
