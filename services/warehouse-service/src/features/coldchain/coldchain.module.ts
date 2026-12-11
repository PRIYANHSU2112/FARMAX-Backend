import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ColdExcursions } from './coldchain.excursions.js';
import { ColdPolicies } from './coldchain.policies.js';
import { ColdchainRepository } from './coldchain.repository.js';
import { coldchainRoutes, iotColdchainRoutes } from './coldchain.routes.js';
import { ColdchainService } from './coldchain.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    coldchainRepository: ColdchainRepository;
    coldchainService: ColdchainService;
    coldExcursions: ColdExcursions;
    coldPolicies: ColdPolicies;
  }
}

/** D-77 W10 cold chain: rooms, sensors, excursions → holds, policies, reports (`/wms/coldchain/*`). */
export const coldchainModule = defineModule({
  name: 'coldchain',
  prefix: '/wms',
  register: (container) => {
    container.register({
      coldchainRepository: asClass(ColdchainRepository).singleton(),
      coldchainService: asClass(ColdchainService).singleton(),
      coldExcursions: asClass(ColdExcursions).singleton(),
      coldPolicies: asClass(ColdPolicies).singleton(),
    });
  },
  routes: coldchainRoutes('panel'),
});

/** Same handlers for the admin panel (`/admin/wms/coldchain/*`). */
export const coldchainAdminModule = defineModule({
  name: 'coldchain-admin',
  prefix: '/admin/wms',
  routes: coldchainRoutes('admin'),
});

/** IoT gateway ingest (`/iot/coldchain/readings`, gateway `/v1/iot/coldchain`): device key, no JWT. */
export const iotColdchainModule = defineModule({
  name: 'coldchain-iot',
  prefix: '/iot/coldchain',
  routes: iotColdchainRoutes,
});
