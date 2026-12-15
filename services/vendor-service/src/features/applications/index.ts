// Public API of the applications feature (D-79 public vendor onboarding #21–35 + staff review).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { VendorRegistry, vendorRegistryAdminRoutes, vendorRegistryRoutes } from './applications.registry.js';
import { ApplicationsRepository } from './applications.repository.js';
import { ApplicationsReview } from './applications.review.js';
import { applicationsAdminRoutes, applicationsPublicRoutes, applicationsVendorRoutes } from './applications.routes.js';
import { ApplicationsService } from './applications.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    applicationsRepository: ApplicationsRepository;
    applicationsService: ApplicationsService;
    applicationsReview: ApplicationsReview;
    vendorRegistry: VendorRegistry;
  }
}

export const applicationsModule = defineModule({
  name: 'vendor-applications',
  prefix: '/vendor-applications',
  register: (container) => {
    container.register({
      applicationsRepository: asClass(ApplicationsRepository).singleton(),
      applicationsService: asClass(ApplicationsService).singleton(),
      applicationsReview: asClass(ApplicationsReview).singleton(),
      vendorRegistry: asClass(VendorRegistry).singleton(),
    });
  },
  routes: applicationsPublicRoutes,
});

export const applicationsAdminModule = defineModule({ name: 'vendor-applications-admin', prefix: '/admin/vendors/applications', routes: applicationsAdminRoutes });
export const applicationsVendorModule = defineModule({ name: 'vendor-onboarding', prefix: '/vendor/onboarding', routes: applicationsVendorRoutes });

export const vendorRegistryAdminModule = defineModule({ name: 'vendor-registry-admin', prefix: '/admin/vendors/registry-checks', routes: vendorRegistryAdminRoutes });
export const vendorRegistryModule = defineModule({ name: 'vendor-registry', prefix: '/vendor/licences/registry-checks', routes: vendorRegistryRoutes });

export { applicationKind } from './applications.saga.js';
