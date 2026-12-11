import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { TransferClaims } from './transfers.claims.js';
import { TransferDocuments } from './transfers.documents.js';
import { TransferReplenishment } from './transfers.replenishment.js';
import { TransfersRepository } from './transfers.repository.js';
import { transfersRoutes } from './transfers.routes.js';
import { TransfersService } from './transfers.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    transfersRepository: TransfersRepository;
    transfersService: TransfersService;
    transferDocuments: TransferDocuments;
    transferClaims: TransferClaims;
    transferReplenishment: TransferReplenishment;
  }
}

/** D-77 W12 transfers (scan, documents, claims), W12.09 lanes, W21.08 engine: `/wms/stock/*`. */
export const transfersModule = defineModule({
  name: 'transfers',
  prefix: '/wms',
  register: (container) => {
    container.register({
      transfersRepository: asClass(TransfersRepository).singleton(),
      transfersService: asClass(TransfersService).singleton(),
      transferDocuments: asClass(TransferDocuments).singleton(),
      transferClaims: asClass(TransferClaims).singleton(),
      transferReplenishment: asClass(TransferReplenishment).singleton(),
    });
  },
  routes: transfersRoutes('panel'),
});

/** Same handlers for the admin panel (`/admin/wms/stock/*`) + claim approve / reject. */
export const transfersAdminModule = defineModule({
  name: 'transfers-admin',
  prefix: '/admin/wms',
  routes: transfersRoutes('admin'),
});
