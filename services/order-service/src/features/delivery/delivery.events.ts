import type {
  LogisticsDeliveryLanesChangedV1,
  LogisticsDeliveryRatesPublishedV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/** D-80: published delivery rates (every version) + lane chunks → the fee read models. */
export const createDeliveryEventHandlers = ({
  deliveryService: svc,
}: Pick<Cradle, 'deliveryService'>): EventHandlerMap => ({
  'logistics.delivery_rates_published.v1': async (e, tx) => {
    await svc.applyRates(tx, e.data as LogisticsDeliveryRatesPublishedV1);
  },
  'logistics.delivery_lanes_changed.v1': async (e, tx) => {
    await svc.applyLanes(tx, e.data as LogisticsDeliveryLanesChangedV1);
  },
});
