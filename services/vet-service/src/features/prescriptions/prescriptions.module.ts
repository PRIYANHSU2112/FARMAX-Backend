import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { PrescriptionsRepository } from './prescriptions.repository.js';
import {
  prescriptionsAdminRoutes,
  prescriptionsDoctorRoutes,
  prescriptionsRoutes,
} from './prescriptions.routes.js';
import { PrescriptionsSearchRepository } from './prescriptions.search.repository.js';
import { PrescriptionsService } from './prescriptions.service.js';
import { PrescriptionsViews } from './prescriptions.views.js';

declare module '@fastify/awilix' {
  interface Cradle {
    prescriptionsRepository: PrescriptionsRepository;
    prescriptionsService: PrescriptionsService;
    prescriptionsViews: PrescriptionsViews;
    /** D-66 search-service hydration (`/internal/vet/search-docs`). */
    prescriptionsSearchRepository: PrescriptionsSearchRepository;
  }
}

/** Farmer `/vet`: prescriptions, outside Rx, public verify. */
export const prescriptionsModule = defineModule({
  name: 'prescriptions',
  prefix: '/vet',
  register: (container) => {
    container.register({
      prescriptionsRepository: asClass(PrescriptionsRepository).singleton(),
      prescriptionsService: asClass(PrescriptionsService).singleton(),
      prescriptionsViews: asClass(PrescriptionsViews).singleton(),
      prescriptionsSearchRepository: asClass(PrescriptionsSearchRepository).singleton(),
    });
  },
  routes: prescriptionsRoutes,
});

/** Doctor `/vet/doctor`: drafting, issue, outside Rx review. */
export const prescriptionsDoctorModule = defineModule({
  name: 'prescriptions-doctor',
  prefix: '/vet/doctor',
  routes: prescriptionsDoctorRoutes,
});

/** Admin `/admin/vet`: prescriptions, templates, warnings, outside Rx. */
export const prescriptionsAdminModule = defineModule({
  name: 'prescriptions-admin',
  prefix: '/admin/vet',
  routes: prescriptionsAdminRoutes,
});
