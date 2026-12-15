// Public API of the profiles feature (D-79: vendor identity owner, licence coverage, master data).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { LicencesService } from './profiles.licences.js';
import { licencesAdminRoutes, licencesVendorRoutes } from './profiles.licences.routes.js';
import { VendorMaster } from './profiles.master.js';
import { ProfilesRepository } from './profiles.repository.js';
import { masterAdminRoutes, masterVendorRoutes, profilesAdminRoutes } from './profiles.routes.js';
import { profilesInternalRoutes } from './profiles.internal.js';
import { ProfilesService } from './profiles.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    profilesRepository: ProfilesRepository;
    profilesService: ProfilesService;
    vendorMaster: VendorMaster;
    licencesService: LicencesService;
  }
}

export const profilesModule = defineModule({
  name: 'vendor-profiles',
  prefix: '/admin/vendors/profiles',
  register: (container) => {
    container.register({
      profilesRepository: asClass(ProfilesRepository).singleton(),
      profilesService: asClass(ProfilesService).singleton(),
      vendorMaster: asClass(VendorMaster).singleton(),
      licencesService: asClass(LicencesService).singleton(),
    });
  },
  routes: profilesAdminRoutes,
});

export const masterAdminModule = defineModule({ name: 'vendor-master-admin', prefix: '/admin/vendors/master', routes: masterAdminRoutes });
export const licencesAdminModule = defineModule({ name: 'vendor-licences-admin', prefix: '/admin/vendors/licences', routes: licencesAdminRoutes });
export const licencesVendorModule = defineModule({ name: 'vendor-licences', prefix: '/vendor/licences', routes: licencesVendorRoutes });
export const masterVendorModule = defineModule({ name: 'vendor-master', prefix: '/vendor', routes: masterVendorRoutes });
export const profilesInternalModule = defineModule({ name: 'vendor-profiles-internal', prefix: '/internal/vendor-profiles', routes: profilesInternalRoutes });

export type { ProfileRow } from './profiles.repository.js';
export type { ProfileSeed } from './profiles.service.js';
export { coversCategory, computeCoverage, earliestCover, requirementsOf } from './profiles.rules.js';
export { profileSchema } from './profiles.docs.js';
export { ADDRESS, PHONE } from './profiles.validation.js';
