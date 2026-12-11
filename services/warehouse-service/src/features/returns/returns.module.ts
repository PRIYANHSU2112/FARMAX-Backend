import { defineModule } from '@farmx/common/server';
import type { OrderReturnApprovedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { WmsReturnsRepository } from './returns.repository.js';
import { returnsRoutes } from './returns.routes.js';
import { WmsReturns } from './returns.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    wmsReturnsRepository: WmsReturnsRepository;
    wmsReturns: WmsReturns;
    returnsEventHandlers: EventHandlerMap;
  }
}

const createReturnsEventHandlers = ({ wmsReturns }: Pick<Cradle, 'wmsReturns'>): EventHandlerMap => ({
  'order.return_approved.v1': (e, tx) => wmsReturns.onReturnApproved(tx, e.data as OrderReturnApprovedV1),
});

/** D-77 W17 returns (pickup, receiving, grading, disposition): `/wms/returns/*`. */
export const returnsModule = defineModule({
  name: 'returns',
  prefix: '/wms',
  register: (container) => {
    container.register({
      wmsReturnsRepository: asClass(WmsReturnsRepository).singleton(),
      wmsReturns: asClass(WmsReturns).singleton(),
      returnsEventHandlers: asFunction(createReturnsEventHandlers).singleton(),
    });
  },
  routes: returnsRoutes('panel'),
});

/** Same handlers for the admin panel (`/admin/wms/returns/*`). */
export const returnsAdminModule = defineModule({
  name: 'returns-admin',
  prefix: '/admin/wms',
  routes: returnsRoutes('admin'),
});
