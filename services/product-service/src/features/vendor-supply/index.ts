// Public API of the vendor-supply feature (D-79: licence coverage → listing suspensions).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { VendorSupplyRepository } from './vendor-supply.repository.js';
import { listingSuspensionRoutes, vendorSupplyInternalRoutes } from './vendor-supply.routes.js';
import { VendorSupplyService } from './vendor-supply.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    vendorSupplyRepository: VendorSupplyRepository;
    vendorSupplyService: VendorSupplyService;
  }
}

export const vendorSupplyModule = defineModule({
  name: 'vendor-supply',
  prefix: '/admin/catalog/listing-suspensions',
  register: (container) => {
    container.register({
      vendorSupplyRepository: asClass(VendorSupplyRepository).singleton(),
      vendorSupplyService: asClass(VendorSupplyService).singleton(),
    });
  },
  routes: listingSuspensionRoutes,
});

/** D-79 P4: licence-centre counts for vendor-service (service token). */
export const vendorSupplyInternalModule = defineModule({
  name: 'vendor-supply-internal',
  prefix: '/internal/products/vendor-supply',
  routes: vendorSupplyInternalRoutes,
});

export { ADMIN_LISTING_TAG } from './vendor-supply.docs.js';
export { uncoveredCategory } from './vendor-supply.rules.js';
