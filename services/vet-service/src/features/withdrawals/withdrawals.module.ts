import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { WithdrawalsRepository } from './withdrawals.repository.js';
import {
  withdrawalsDoctorRoutes,
  withdrawalsRoutes,
  withdrawalsAdminRoutes,
} from './withdrawals.routes.js';
import { WithdrawalsService } from './withdrawals.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    withdrawalsRepository: WithdrawalsRepository;
    withdrawalsService: WithdrawalsService;
  }
}

/** Farmer `/vet`: withdrawal tracker (C-20b) + public safe dates. */
export const withdrawalsModule = defineModule({
  name: 'withdrawals',
  prefix: '/vet',
  register: (container) => {
    container.register({
      withdrawalsRepository: asClass(WithdrawalsRepository).singleton(),
      withdrawalsService: asClass(WithdrawalsService).singleton(),
    });
  },
  routes: withdrawalsRoutes,
});

/** Doctor `/vet/doctor`: residue clearance. */
export const withdrawalsDoctorModule = defineModule({
  name: 'withdrawals-doctor',
  prefix: '/vet/doctor',
  routes: withdrawalsDoctorRoutes,
});

/** Admin `/admin/vet`: safe-to-sell dates. */
export const withdrawalsAdminModule = defineModule({
  name: 'withdrawals-admin',
  prefix: '/admin/vet',
  routes: withdrawalsAdminRoutes,
});
