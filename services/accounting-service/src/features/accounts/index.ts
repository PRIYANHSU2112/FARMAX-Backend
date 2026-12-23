import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { AccountsRepository } from './accounts.repository.js';
import { accountsRoutes } from './accounts.routes.js';
import { AccountsService } from './accounts.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    accountsRepository: AccountsRepository;
    accountsService: AccountsService;
  }
}

/** Chart of accounts and parties. */
export const accountsModule = defineModule({
  name: 'accounts',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({
      accountsRepository: asClass(AccountsRepository).singleton(),
      accountsService: asClass(AccountsService).singleton(),
    });
  },
  routes: accountsRoutes,
});
