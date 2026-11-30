import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { CallsRepository } from './calls.repository.js';
import { callsDoctorRoutes, callsRoutes } from './calls.routes.js';
import { CallsService } from './calls.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    callsRepository: CallsRepository;
    callsService: CallsService;
  }
}

/** Farmer app `/vet`: "Call me" + the telephony webhook. */
export const callsModule = defineModule({
  name: 'calls',
  prefix: '/vet',
  register: (container) => {
    container.register({
      callsRepository: asClass(CallsRepository).singleton(),
      callsService: asClass(CallsService).singleton(),
    });
  },
  routes: callsRoutes,
});

/** Doctor panel `/vet/doctor`: call the farmer. */
export const callsDoctorModule = defineModule({
  name: 'calls-doctor',
  prefix: '/vet/doctor',
  routes: callsDoctorRoutes,
});
