import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { RtcRepository } from './rtc.repository.js';
import { rtcAdminRoutes, rtcDoctorRoutes, rtcRoutes } from './rtc.routes.js';
import { RtcService } from './rtc.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    rtcRepository: RtcRepository;
    rtcService: RtcService;
  }
}

/** Farmer app `/vet` (D-81 P4): in-app calls + the Agora webhook. */
export const rtcModule = defineModule({
  name: 'rtc',
  prefix: '/vet',
  register: (container) => {
    container.register({
      rtcRepository: asClass(RtcRepository).singleton(),
      rtcService: asClass(RtcService).singleton(),
    });
  },
  routes: rtcRoutes,
});

/** Vet app `/vet/doctor`: in-app calls. */
export const rtcDoctorModule = defineModule({
  name: 'rtc-doctor',
  prefix: '/vet/doctor',
  routes: rtcDoctorRoutes,
});

/** Admin `/admin/vet`: Live consults. */
export const rtcAdminModule = defineModule({
  name: 'rtc-admin',
  prefix: '/admin/vet',
  routes: rtcAdminRoutes,
});
