import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { VetsRepository } from './vets.repository.js';
import { vetsAdminRoutes, vetsDoctorRoutes } from './vets.routes.js';
import { VetsService } from './vets.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    vetsRepository: VetsRepository;
    vetsService: VetsService;
  }
}

/** Admin `/admin/vet/vets`: profiles, verification, documents. */
export const vetsModule = defineModule({
  name: 'vets',
  prefix: '/admin/vet',
  register: (container) => {
    container.register({
      vetsRepository: asClass(VetsRepository).singleton(),
      vetsService: asClass(VetsService).singleton(),
    });
  },
  routes: vetsAdminRoutes,
});

/** Doctor `/vet/doctor/me…`: own profile and presence. */
export const vetsDoctorModule = defineModule({
  name: 'vets-doctor',
  prefix: '/vet/doctor',
  routes: vetsDoctorRoutes,
});
