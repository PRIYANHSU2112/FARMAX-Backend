import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ValuationRepository } from './valuation.repository.js';
import { valuationRoutes } from './valuation.routes.js';
import { ValuationService } from './valuation.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    valuationRepository: ValuationRepository;
    valuationService: ValuationService;
  }
}

/** D-77 W21.09 valuation + receiving landed charges (`/wms/valuation/*`, `/wms/receiving/:id/charges`). */
export const valuationModule = defineModule({
  name: 'valuation',
  prefix: '/wms',
  register: (container) => {
    container.register({
      valuationRepository: asClass(ValuationRepository).singleton(),
      valuationService: asClass(ValuationService).singleton(),
    });
  },
  routes: valuationRoutes('panel'),
});

/** Same reads for the admin panel + run / review / lock (GLOBAL settlements.approve). */
export const valuationAdminModule = defineModule({
  name: 'valuation-admin',
  prefix: '/admin/wms',
  routes: valuationRoutes('admin'),
});
