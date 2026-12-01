import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ReviewsRepository } from './reviews.repository.js';
import { reviewsAdminRoutes, reviewsDoctorRoutes, reviewsRoutes } from './reviews.routes.js';
import { ReviewsService } from './reviews.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    reviewsRepository: ReviewsRepository;
    reviewsService: ReviewsService;
  }
}

/** Farmer `/vet`: reviews. */
export const reviewsModule = defineModule({
  name: 'reviews',
  prefix: '/vet',
  register: (container) => {
    container.register({
      reviewsRepository: asClass(ReviewsRepository).singleton(),
      reviewsService: asClass(ReviewsService).singleton(),
    });
  },
  routes: reviewsRoutes,
});

export const reviewsDoctorModule = defineModule({
  name: 'reviews-doctor',
  prefix: '/vet/doctor',
  routes: reviewsDoctorRoutes,
});

export const reviewsAdminModule = defineModule({
  name: 'reviews-admin',
  prefix: '/admin/vet',
  routes: reviewsAdminRoutes,
});
