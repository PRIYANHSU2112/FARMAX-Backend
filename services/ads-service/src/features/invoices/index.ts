// Public API of the invoices feature (GST tax invoices + credit notes of ad bookings).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { InvoicesRepository } from './invoices.repository.js';
import { invoicesAdminRoutes, invoicesVendorRoutes } from './invoices.routes.js';
import { InvoicesService } from './invoices.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    invoicesRepository: InvoicesRepository;
    invoicesService: InvoicesService;
  }
}

export const invoicesModule = defineModule({
  name: 'invoices',
  prefix: '/vendor/ads/invoices',
  register: (container) => {
    container.register({
      invoicesRepository: asClass(InvoicesRepository).singleton(),
      invoicesService: asClass(InvoicesService).singleton(),
    });
  },
  routes: invoicesVendorRoutes,
});

export const invoicesAdminModule = defineModule({
  name: 'invoices-admin',
  prefix: '/admin/ads/invoices',
  routes: invoicesAdminRoutes,
});

export { buyerOf } from './invoices.service.js';
export type { Buyer, InvoiceLine, InvoiceView, TaxParts } from './invoices.service.js';
export { invoiceExample, invoiceSchema } from './invoices.docs.js';
