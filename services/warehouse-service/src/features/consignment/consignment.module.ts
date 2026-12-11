import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { consignmentInternalRoutes } from './consignment.internal.routes.js';
import { SorAgeing } from './consignment.jobs.js';
import { ConsignmentRepository } from './consignment.repository.js';
import { consignmentRoutes } from './consignment.routes.js';
import { ConsignmentService } from './consignment.service.js';
import { TitleEvents } from './consignment.titles.js';

declare module '@fastify/awilix' {
  interface Cradle {
    consignmentRepository: ConsignmentRepository;
    consignmentService: ConsignmentService;
    titleEvents: TitleEvents;
    sorAgeing: SorAgeing;
  }
}

/** D-77 W19 vendor stock: ownership rules, title events, SOR returns due (`/wms/vendors/*`). */
export const consignmentModule = defineModule({
  name: 'consignment',
  prefix: '/wms',
  register: (container) => {
    container.register({
      consignmentRepository: asClass(ConsignmentRepository).singleton(),
      consignmentService: asClass(ConsignmentService).singleton(),
      titleEvents: asClass(TitleEvents).singleton(),
      sorAgeing: asClass(SorAgeing).singleton(),
    });
  },
  routes: consignmentRoutes('panel'),
});

/** Same handlers for the admin panel + rule approve / reject (GLOBAL vendors.approve). */
export const consignmentAdminModule = defineModule({
  name: 'consignment-admin',
  prefix: '/admin/wms',
  routes: consignmentRoutes('admin'),
});

/** `/internal/wms/title-events/:id` for vendor-service payable pricing (service token). */
export const consignmentInternalModule = defineModule({
  name: 'consignment-internal',
  prefix: '/internal/wms',
  routes: consignmentInternalRoutes,
});
