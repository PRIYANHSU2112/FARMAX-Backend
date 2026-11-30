import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ApplicationsRepository } from './applications.repository.js';
import { applicationsAdminRoutes, applicationsFarmerRoutes } from './applications.routes.js';
import { ApplicationsService } from './applications.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    applicationsRepository: ApplicationsRepository;
    applicationsService: ApplicationsService;
  }
}

/** Farmer app `/vet/applications`: apply as a freelance vet. */
export const applicationsModule = defineModule({
  name: 'applications',
  prefix: '/vet',
  register: (container) => {
    container.register({
      applicationsRepository: asClass(ApplicationsRepository).singleton(),
      applicationsService: asClass(ApplicationsService).singleton(),
    });
  },
  routes: applicationsFarmerRoutes,
});

/** Admin `/admin/vet/applications`: review, approve, reject. */
export const applicationsAdminModule = defineModule({
  name: 'applications-admin',
  prefix: '/admin/vet',
  routes: applicationsAdminRoutes,
});
