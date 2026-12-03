import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { AssetsRepository } from './assets.repository.js';
import { assetsRoutes } from './assets.routes.js';
import { AssetsService } from './assets.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    assetsRepository: AssetsRepository;
    /** D-67 cold-chain assets (packing, custody issue / reset, returns). */
    assetsService: AssetsService;
  }
}

/** D-67 cold-chain assets: warehouse panel `/wms/assets`. */
export const assetsModule = defineModule({
  name: 'assets',
  prefix: '/wms',
  register: (container) => {
    container.register({
      assetsRepository: asClass(AssetsRepository).singleton(),
      assetsService: asClass(AssetsService).singleton(),
    });
  },
  routes: assetsRoutes('panel'),
});

/** Same handlers on the admin panel (`/admin/wms/assets`, GLOBAL). */
export const assetsAdminModule = defineModule({
  name: 'assets-admin',
  prefix: '/admin/wms',
  routes: assetsRoutes('admin'),
});
