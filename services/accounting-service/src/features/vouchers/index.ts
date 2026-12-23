import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { VouchersRepository } from './vouchers.repository.js';
import { vouchersRoutes } from './vouchers.routes.js';
import { VouchersService } from './vouchers.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    vouchersRepository: VouchersRepository;
    vouchersService: VouchersService;
  }
}

/** Manual journals and opening balances, with their approval. */
export const vouchersModule = defineModule({
  name: 'vouchers',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({
      vouchersRepository: asClass(VouchersRepository).singleton(),
      vouchersService: asClass(VouchersService).singleton(),
    });
  },
  routes: vouchersRoutes,
});
