import { defineModule } from '@farmx/common/server';
import type { OrderDeliveredV1, OrderPaidV1, OrderStockReleaseV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { RepeatsRepository } from './repeats.repository.js';
import { repeatsRoutes, repeatsAdminRoutes } from './repeats.routes.js';
import { RepeatsService } from './repeats.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    repeatsRepository: RepeatsRepository;
    repeatsService: RepeatsService;
    repeatsEventHandlers: EventHandlerMap;
  }
}

/** Cycle order outcomes (inside the inbox transaction; the dispensing handlers run first). */
const createRepeatsEventHandlers = ({
  repeatsService,
}: Pick<Cradle, 'repeatsService'>): EventHandlerMap => ({
  'order.paid.v1': (event, tx) => repeatsService.onPaid(tx, event.data as OrderPaidV1),
  'order.delivered.v1': (event, tx) =>
    repeatsService.onDelivered(tx, event.data as OrderDeliveredV1),
  'order.cancelled.v1': (event, tx) =>
    repeatsService.onOrderDead(tx, event.data as OrderStockReleaseV1),
  'order.failed.v1': (event, tx) =>
    repeatsService.onOrderDead(tx, event.data as OrderStockReleaseV1),
  'order.rejected.v1': (event, tx) =>
    repeatsService.onOrderDead(tx, event.data as OrderStockReleaseV1),
});

/** Farmer `/vet`: auto-repeat (C-20a). */
export const repeatsModule = defineModule({
  name: 'repeats',
  prefix: '/vet',
  register: (container) => {
    container.register({
      repeatsRepository: asClass(RepeatsRepository).singleton(),
      repeatsService: asClass(RepeatsService).singleton(),
      repeatsEventHandlers: asFunction(createRepeatsEventHandlers).singleton(),
    });
  },
  routes: repeatsRoutes,
});

/** Admin `/admin/vet`: auto-repeat plans. */
export const repeatsAdminModule = defineModule({
  name: 'repeats-admin',
  prefix: '/admin/vet',
  routes: repeatsAdminRoutes,
});
