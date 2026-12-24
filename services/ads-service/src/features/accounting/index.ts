// Public API of the accounting feature (D-84: what accounting-service reads from ads).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { accountingInternalRoutes } from './accounting.internal.routes.js';
import { AccountingRepository } from './accounting.repository.js';

declare module '@fastify/awilix' {
  interface Cradle {
    accountingRepository: AccountingRepository;
  }
}

export const accountingInternalModule = defineModule({
  name: 'accounting-internal',
  prefix: '/internal/ads/accounting',
  register: (container) => {
    container.register({ accountingRepository: asClass(AccountingRepository).singleton() });
  },
  routes: accountingInternalRoutes,
});
