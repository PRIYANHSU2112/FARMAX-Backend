// Public API of the advertisers feature (the advertiser profile of a vendor that books ads).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { AdvertisersRepository } from './advertisers.repository.js';
import { advertisersInternalRoutes } from './advertisers.internal.routes.js';
import { advertisersRoutes } from './advertisers.routes.js';
import { AdvertisersService } from './advertisers.service.js';
import { AdvertiserVendorLink } from './advertisers.vendor.js';

declare module '@fastify/awilix' {
  interface Cradle {
    advertisersRepository: AdvertisersRepository;
    advertisersService: AdvertisersService;
    advertiserVendorLink: AdvertiserVendorLink;
  }
}

export const advertisersModule = defineModule({
  name: 'advertisers',
  prefix: '/admin/ads/advertisers',
  register: (container) => {
    container.register({
      advertisersRepository: asClass(AdvertisersRepository).singleton(),
      advertisersService: asClass(AdvertisersService).singleton(),
      advertiserVendorLink: asClass(AdvertiserVendorLink).singleton(),
    });
  },
  routes: advertisersRoutes,
});

/** D-79: internal advertiser routes for vendor-service sagas (service token). */
export const advertisersInternalModule = defineModule({
  name: 'advertisers-internal',
  prefix: '/internal/ads/advertisers',
  routes: advertisersInternalRoutes,
});

export type { AdvertiserView, BrandKit } from './advertisers.types.js';
export { UNCOVERED, licenceUntilFor } from './advertisers.vendor.js';
