import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { AvailabilityRepository } from './availability.repository.js';
import { availabilityAdminRoutes, availabilityDoctorRoutes } from './availability.routes.js';
import { AvailabilityService } from './availability.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    availabilityRepository: AvailabilityRepository;
    availabilityService: AvailabilityService;
  }
}

/** Admin `/admin/vet`: vet rules, time off and clinic holidays. */
export const availabilityModule = defineModule({
  name: 'availability',
  prefix: '/admin/vet',
  register: (container) => {
    container.register({
      availabilityRepository: asClass(AvailabilityRepository).singleton(),
      availabilityService: asClass(AvailabilityService).singleton(),
    });
  },
  routes: availabilityAdminRoutes,
});

/** Doctor `/vet/doctor/me/…`: own rules and time off. */
export const availabilityDoctorModule = defineModule({
  name: 'availability-doctor',
  prefix: '/vet/doctor',
  routes: availabilityDoctorRoutes,
});
