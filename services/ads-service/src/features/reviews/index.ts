// Public API of the reviews feature (ad review queue, the three gates and their decisions).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { reviewsRoutes } from './reviews.routes.js';
import { ReviewsService } from './reviews.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    reviewsService: ReviewsService;
  }
}

export const reviewsModule = defineModule({
  name: 'reviews',
  prefix: '/admin/ads',
  register: (container) => {
    container.register({ reviewsService: asClass(ReviewsService).singleton() });
  },
  routes: reviewsRoutes,
});
