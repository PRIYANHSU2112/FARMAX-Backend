import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { AccountingRepository } from './accounting.repository.js';
import { accountingInternalRoutes } from './accounting.internal.routes.js';
import { accountingRoutes } from './accounting.routes.js';
import { AccountingService } from './accounting.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    accountingRepository: AccountingRepository;
    accountingService: AccountingService;
  }
}

/** D-78 D5 supplier invoices: warehouse panel (`/wms`). */
export const accountingModule = defineModule({
  name: 'accounting',
  prefix: '/wms',
  register: (container) => {
    container.register({
      accountingRepository: asClass(AccountingRepository).singleton(),
      accountingService: asClass(AccountingService).singleton(),
    });
  },
  routes: accountingRoutes('panel'),
});

/** Same handlers for the admin panel (`/admin/wms`). */
export const accountingAdminModule = defineModule({
  name: 'accounting-admin',
  prefix: '/admin/wms',
  routes: accountingRoutes('admin'),
});

/** D-84 accounting-service: feeds and the month-end list (service token). */
export const accountingInternalModule = defineModule({
  name: 'accounting-internal',
  prefix: '/internal/wms/accounting',
  routes: accountingInternalRoutes,
});
