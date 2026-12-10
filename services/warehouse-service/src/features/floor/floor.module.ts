import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { FloorCompat } from './floor.compat.js';
import { FloorMoves } from './floor.moves.js';
import { FloorPutaway } from './floor.putaway.js';
import { FloorRepository } from './floor.repository.js';
import { floorRoutes, strategySetupRoutes } from './floor.routes.js';
import { FloorService } from './floor.service.js';
import { FloorStorage } from './floor.storage.js';

declare module '@fastify/awilix' {
  interface Cradle {
    floorRepository: FloorRepository;
    floorCompat: FloorCompat;
    floorService: FloorService;
    floorPutaway: FloorPutaway;
    floorMoves: FloorMoves;
    floorStorage: FloorStorage;
  }
}

/** D-74 W8 floor: put-away, replenishment, bin transfer, storage screens, my tasks (panel `/wms`). */
export const floorModule = defineModule({
  name: 'floor',
  prefix: '/wms',
  register: (container) => {
    container.register({
      floorRepository: asClass(FloorRepository).singleton(),
      floorCompat: asClass(FloorCompat).singleton(),
      floorService: asClass(FloorService).singleton(),
      floorPutaway: asClass(FloorPutaway).singleton(),
      floorMoves: asClass(FloorMoves).singleton(),
      floorStorage: asClass(FloorStorage).singleton(),
    });
  },
  routes: floorRoutes('panel'),
});

/** Same handlers for the admin panel (`/admin/wms`). */
export const floorAdminModule = defineModule({
  name: 'floor-admin',
  prefix: '/admin/wms',
  routes: floorRoutes('admin'),
});

/** Put-away strategy setup (`/admin/warehouses/:id/putaway-strategy`). */
export const floorSetupModule = defineModule({
  name: 'floor-setup',
  prefix: '/admin/warehouses',
  routes: strategySetupRoutes,
});
