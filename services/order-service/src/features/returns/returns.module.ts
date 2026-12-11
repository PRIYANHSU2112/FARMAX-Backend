import { defineModule } from '@farmx/common/server';
import type { WarehouseReturnUpdatedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { CreditNoteRequestsService } from './returns.credit.js';
import { ReturnsRepository } from './returns.repository.js';
import { creditNoteRequestRoutes, returnsAdminRoutes } from './returns.routes.js';
import { ReturnsService } from './returns.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    returnsRepository: ReturnsRepository;
    returnsService: ReturnsService;
    creditNoteRequestsService: CreditNoteRequestsService;
    returnEventHandlers: EventHandlerMap;
  }
}

/** Warehouse return snapshots → order return (inside the inbox transaction). */
const createReturnEventHandlers = ({ returnsService }: Pick<Cradle, 'returnsService'>): EventHandlerMap => ({
  'warehouse.return_updated.v1': (e, tx) =>
    returnsService.onWarehouseUpdate(tx, e.data as WarehouseReturnUpdatedV1),
});

/** W17 returns (D-77): `/admin/orders/returns`. */
export const returnsAdminModule = defineModule({
  name: 'returns-admin',
  prefix: '/admin/orders/returns',
  register: (container) => {
    container.register({
      returnsRepository: asClass(ReturnsRepository).singleton(),
      returnsService: asClass(ReturnsService).singleton(),
      creditNoteRequestsService: asClass(CreditNoteRequestsService).singleton(),
      returnEventHandlers: asFunction(createReturnEventHandlers).singleton(),
    });
  },
  routes: returnsAdminRoutes,
});

/** W17.09 = W20.04 credit-note requests: `/admin/invoices/credit-note-requests`. */
export const creditNoteRequestsModule = defineModule({
  name: 'credit-note-requests',
  prefix: '/admin/invoices/credit-note-requests',
  routes: creditNoteRequestRoutes,
});
