// Public API of the creatives feature (Creative Studio, eight prechecks, review words).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { CreativesRepository } from './creatives.repository.js';
import { creativesVendorRoutes, reviewTermsRoutes } from './creatives.routes.js';
import { CreativesService } from './creatives.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    creativesRepository: CreativesRepository;
    creativesService: CreativesService;
  }
}

export const creativesModule = defineModule({
  name: 'creatives',
  prefix: '/vendor/ads',
  register: (container) => {
    container.register({
      creativesRepository: asClass(CreativesRepository).singleton(),
      creativesService: asClass(CreativesService).singleton(),
    });
  },
  routes: creativesVendorRoutes,
});

export const reviewTermsModule = defineModule({
  name: 'review-terms',
  prefix: '/admin/ads/review-terms',
  routes: reviewTermsRoutes,
});

export type { CreativeRow } from './creatives.repository.js';
export { type CreativeView, toCreativeView } from './creatives.service.js';
export { REJECT_CODES, RETURN_CODES, type Rendition } from './creatives.rules.js';
