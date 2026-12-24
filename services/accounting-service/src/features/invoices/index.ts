import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { invoicesRoutes } from './invoices.routes.js';
import { InvoicesService } from './invoices.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    invoicesService: InvoicesService;
  }
}

/** Invoices for sales outside the shop, their credit notes, and money received. */
export const invoicesModule = defineModule({
  name: 'invoices',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({ invoicesService: asClass(InvoicesService).singleton() });
  },
  routes: invoicesRoutes,
});
