import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { billsRoutes } from './bills.routes.js';
import { BillsService } from './bills.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    billsService: BillsService;
  }
}

/** Expense bills, and the bills of vets and labs. Their approval is the voucher flow. */
export const billsModule = defineModule({
  name: 'bills',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({ billsService: asClass(BillsService).singleton() });
  },
  routes: billsRoutes,
});
