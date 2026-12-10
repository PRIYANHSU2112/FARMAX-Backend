// Public API of the advertisers feature (the advertiser profile of a vendor that books ads).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { AdvertisersRepository } from './advertisers.repository.js';
import { advertisersRoutes } from './advertisers.routes.js';
import { AdvertisersService } from './advertisers.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    advertisersRepository: AdvertisersRepository;
    advertisersService: AdvertisersService;
  }
}

export const advertisersModule = defineModule({
  name: 'advertisers',
  prefix: '/admin/ads/advertisers',
  register: (container) => {
    container.register({
      advertisersRepository: asClass(AdvertisersRepository).singleton(),
      advertisersService: asClass(AdvertisersService).singleton(),
    });
  },
  routes: advertisersRoutes,
});

export type { AdvertiserView, BrandKit } from './advertisers.types.js';
