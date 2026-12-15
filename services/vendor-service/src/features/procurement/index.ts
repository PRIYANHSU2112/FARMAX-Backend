// Public API of the procurement feature (D-79 P6 #57–68: rate card, quotations, vendor POs, papers, dispatches, three-way match).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { PurchaseOrdersService } from './procurement.orders.js';
import { QuotationsService } from './procurement.quotations.js';
import { ProcurementRepository } from './procurement.repository.js';
import { procurementAdminRoutes, procurementInternalRoutes, procurementVendorRoutes } from './procurement.routes.js';

declare module '@fastify/awilix' {
  interface Cradle {
    procurementRepository: ProcurementRepository;
    quotationsService: QuotationsService;
    purchaseOrdersService: PurchaseOrdersService;
  }
}

export const procurementAdminModule = defineModule({
  name: 'vendor-procurement-admin',
  prefix: '/admin/vendors/procurement',
  register: (container) => {
    container.register({
      procurementRepository: asClass(ProcurementRepository).singleton(),
      quotationsService: asClass(QuotationsService).singleton(),
      purchaseOrdersService: asClass(PurchaseOrdersService).singleton(),
    });
  },
  routes: procurementAdminRoutes,
});

export const procurementVendorModule = defineModule({ name: 'vendor-procurement', prefix: '/vendor', routes: procurementVendorRoutes });
export const procurementInternalModule = defineModule({ name: 'vendor-procurement-internal', prefix: '/internal/procurement', routes: procurementInternalRoutes });
