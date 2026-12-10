import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ReceivingClaims } from './receiving.claims.js';
import { ReceivingReports } from './receiving.reports.js';
import { ReceivingRepository } from './receiving.repository.js';
import { receivingRoutes } from './receiving.routes.js';
import { ReceivingService } from './receiving.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    receivingRepository: ReceivingRepository;
    receivingService: ReceivingService;
    receivingClaims: ReceivingClaims;
    receivingReports: ReceivingReports;
  }
}

/** D-74 W6 receiving / inspection / GRN / variances / debit notes: panel `/wms/receiving*`. */
export const receivingModule = defineModule({
  name: 'receiving',
  prefix: '/wms',
  register: (container) => {
    container.register({
      receivingRepository: asClass(ReceivingRepository).singleton(),
      receivingService: asClass(ReceivingService).singleton(),
      receivingClaims: asClass(ReceivingClaims).singleton(),
      receivingReports: asClass(ReceivingReports).singleton(),
    });
  },
  routes: receivingRoutes('panel'),
});

/** Same handlers for the admin panel (`/admin/wms/receiving*`) + matrix approvals. */
export const receivingAdminModule = defineModule({
  name: 'receiving-admin',
  prefix: '/admin/wms',
  routes: receivingRoutes('admin'),
});
