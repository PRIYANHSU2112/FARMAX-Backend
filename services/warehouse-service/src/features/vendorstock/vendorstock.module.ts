import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { VendorConsignments } from './vendorstock.consignments.js';
import { VendorDamage } from './vendorstock.damage.js';
import { VendorStockRepository } from './vendorstock.repository.js';
import { vendorDamageRoutes, vendorStockInternalRoutes, vendorStockRoutes } from './vendorstock.routes.js';
import { VendorStockService } from './vendorstock.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    vendorStockRepository: VendorStockRepository;
    vendorStockService: VendorStockService;
    vendorConsignments: VendorConsignments;
    vendorDamage: VendorDamage;
  }
}

/** D-79 P7 vendor portal stock views (`/vendor/*`; gateway `/v1/vendor/{consignments,inventory,expiry,damage-incidents}`). */
export const vendorStockModule = defineModule({
  name: 'vendorstock',
  prefix: '/vendor',
  register: (container) => {
    container.register({
      vendorStockRepository: asClass(VendorStockRepository).singleton(),
      vendorStockService: asClass(VendorStockService).singleton(),
      vendorConsignments: asClass(VendorConsignments).singleton(),
      vendorDamage: asClass(VendorDamage).singleton(),
    });
  },
  routes: vendorStockRoutes,
});

/** Staff side: damage incidents, disposition queue, storage charges (warehouse panel). */
export const vendorDamageModule = defineModule({ name: 'vendordamage', prefix: '/wms', routes: vendorDamageRoutes('panel') });

/** Same handlers for the admin panel (GLOBAL). */
export const vendorDamageAdminModule = defineModule({ name: 'vendordamage-admin', prefix: '/admin/wms', routes: vendorDamageRoutes('admin') });

/** D-79 P8 `/internal/wms/vendor-stock/*` for vendor-service liquidation (service token). */
export const vendorStockInternalModule = defineModule({ name: 'vendorstock-internal', prefix: '/internal/wms/vendor-stock', routes: vendorStockInternalRoutes });
