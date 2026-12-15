// Public API of the agreements feature (D-79 P4 #37–41: draft → send → OTP acceptance → countersign).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { AgreementsRepository } from './agreements.repository.js';
import { agreementsAdminRoutes, agreementsVendorRoutes } from './agreements.routes.js';
import { AgreementsService } from './agreements.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    agreementsRepository: AgreementsRepository;
    agreementsService: AgreementsService;
  }
}

export const agreementsAdminModule = defineModule({
  name: 'vendor-agreements-admin',
  prefix: '/admin/vendors/agreements',
  register: (container) => {
    container.register({
      agreementsRepository: asClass(AgreementsRepository).singleton(),
      agreementsService: asClass(AgreementsService).singleton(),
    });
  },
  routes: agreementsAdminRoutes,
});

export const agreementsVendorModule = defineModule({ name: 'vendor-agreements', prefix: '/vendor/agreements', routes: agreementsVendorRoutes });
