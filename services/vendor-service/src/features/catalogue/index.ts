// Public API of the catalogue feature (D-79 P5 #48–56: vendor catalogue check, corrections, history).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { CatalogueRepository } from './catalogue.repository.js';
import { catalogueAdminRoutes, catalogueVendorRoutes } from './catalogue.routes.js';
import { CatalogueService } from './catalogue.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    catalogueRepository: CatalogueRepository;
    catalogueService: CatalogueService;
  }
}

export const catalogueAdminModule = defineModule({
  name: 'vendor-catalogue-admin',
  prefix: '/admin/vendors/catalogue',
  register: (container) => {
    container.register({
      catalogueRepository: asClass(CatalogueRepository).singleton(),
      catalogueService: asClass(CatalogueService).singleton(),
    });
  },
  routes: catalogueAdminRoutes,
});

export const catalogueVendorModule = defineModule({ name: 'vendor-catalogue', prefix: '/vendor/catalogue', routes: catalogueVendorRoutes });
