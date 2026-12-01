import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ClinicalRepository } from './clinical.repository.js';
import { clinicalDoctorRoutes, clinicalRoutes, clinicalAdminRoutes } from './clinical.routes.js';
import { ClinicalService } from './clinical.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    clinicalRepository: ClinicalRepository;
    clinicalService: ClinicalService;
  }
}

/** Farmer `/vet`: consultation summary. */
export const clinicalModule = defineModule({
  name: 'clinical',
  prefix: '/vet',
  register: (container) => {
    container.register({
      clinicalRepository: asClass(ClinicalRepository).singleton(),
      clinicalService: asClass(ClinicalService).singleton(),
    });
  },
  routes: clinicalRoutes,
});

/** Doctor `/vet/doctor`: notes, follow-ups, workspace, patients. */
export const clinicalDoctorModule = defineModule({
  name: 'clinical-doctor',
  prefix: '/vet/doctor',
  routes: clinicalDoctorRoutes,
});

/** Admin `/admin/vet`: field visits and follow-ups. */
export const clinicalAdminModule = defineModule({
  name: 'clinical-admin',
  prefix: '/admin/vet',
  routes: clinicalAdminRoutes,
});
