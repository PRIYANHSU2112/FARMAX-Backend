import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { createBankEventHandlers } from './bank.events.js';
import { BankRepository } from './bank.repository.js';
import { bankAdminRoutes, driverBankRoutes } from './bank.routes.js';
import { BankService } from './bank.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    bankRepository: BankRepository;
    bankService: BankService;
    bankEventHandlers: EventHandlerMap;
  }
}

/** Driver app `/driver-app/bank` (bank account for payouts). */
export const driverBankModule = defineModule({
  name: 'bank',
  prefix: '/driver-app',
  register: (container) => {
    container.register({
      bankRepository: asClass(BankRepository).singleton(),
      bankService: asClass(BankService).singleton(),
      bankEventHandlers: asFunction(createBankEventHandlers).singleton(),
    });
  },
  routes: driverBankRoutes,
});

/** Admin panel `/admin/logistics/bank-accounts` (change approvals, GLOBAL). */
export const bankAdminModule = defineModule({
  name: 'bank-admin',
  prefix: '/admin/logistics',
  routes: bankAdminRoutes,
});
