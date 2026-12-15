// Public API of the liquidation feature (D-79 P8 #164–183: ladders, programmes → order-service promotions, day-180, report).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { Day180Service } from './liquidation.day180.js';
import { LiquidationRepository } from './liquidation.repository.js';
import { liquidationAdminRoutes, liquidationInternalRoutes, liquidationVendorRoutes } from './liquidation.routes.js';
import { LiquidationService } from './liquidation.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    liquidationRepository: LiquidationRepository;
    liquidationService: LiquidationService;
    day180Service: Day180Service;
  }
}

export const liquidationAdminModule = defineModule({
  name: 'vendor-liquidation-admin',
  prefix: '/admin/vendors/liquidation',
  register: (container) => {
    container.register({
      liquidationRepository: asClass(LiquidationRepository).singleton(),
      liquidationService: asClass(LiquidationService).singleton(),
      day180Service: asClass(Day180Service).singleton(),
    });
  },
  routes: liquidationAdminRoutes,
});

export const liquidationVendorModule = defineModule({ name: 'vendor-liquidation', prefix: '/vendor', routes: liquidationVendorRoutes });
export const liquidationInternalModule = defineModule({ name: 'vendor-liquidation-internal', prefix: '/internal/liquidation', routes: liquidationInternalRoutes });
