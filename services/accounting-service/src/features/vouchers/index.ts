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

export { VOUCHER_KINDS } from './vouchers.service.js';
export { voucherDoc } from './vouchers.routes.js';
export type { UnbilledService, VoucherRow } from './vouchers.repository.js';

/** Entries people make (journals, opening balances, bills, invoices, money received), with their approval. */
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
