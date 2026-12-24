import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { createStatementsEventHandlers } from './statements.events.js';
import { StatementsRepository } from './statements.repository.js';
import { PaymentReturnsService } from './statements.returns.js';
import { financeRoutes, statementsRoutes, walletRoutes } from './statements.routes.js';
import { StatementsService } from './statements.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    statementsRepository: StatementsRepository;
    statementsService: StatementsService;
    paymentReturnsService: PaymentReturnsService;
    statementsEventHandlers: EventHandlerMap;
  }
}

/** Driver app `/driver-app/wallet*` (+ the statements engine). */
export const walletModule = defineModule({
  name: 'wallet',
  prefix: '/driver-app',
  register: (container) => {
    container.register({
      statementsRepository: asClass(StatementsRepository).singleton(),
      statementsService: asClass(StatementsService).singleton(),
      paymentReturnsService: asClass(PaymentReturnsService).singleton(),
      statementsEventHandlers: asFunction(createStatementsEventHandlers).singleton(),
    });
  },
  routes: walletRoutes,
});

/** Warehouse panel `/logistics/statements` (scoped, read only). */
export const statementsModule = defineModule({
  name: 'statements',
  prefix: '/logistics',
  routes: statementsRoutes('panel'),
});

/** Admin panel `/admin/logistics/statements` (GLOBAL) + finance actions + TDS report. */
export const statementsAdminModule = defineModule({
  name: 'statements-admin',
  prefix: '/admin/logistics',
  routes: async (app, opts) => {
    await statementsRoutes('admin')(app, opts);
    await financeRoutes(app, opts);
  },
});
