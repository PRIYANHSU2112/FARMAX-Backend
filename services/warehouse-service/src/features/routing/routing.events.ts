import type {
  LogisticsDeliveryLanesChangedV1,
  LogisticsDeliveryRatesPublishedV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/** D-80 P5: published delivery rates + lane chunks → the shipment cost read models. */
export const createRoutingEventHandlers = ({
  deliveryCostRepository: repo,
}: Pick<Cradle, 'deliveryCostRepository'>): EventHandlerMap => ({
  'logistics.delivery_rates_published.v1': async (e, tx) => {
    const d = e.data as LogisticsDeliveryRatesPublishedV1;
    await repo.applyRates(tx, d.version, new Date(d.publishedAt), d.rates);
  },
  'logistics.delivery_lanes_changed.v1': async (e, tx) => {
    await repo.applyLaneChunk(tx, e.data as LogisticsDeliveryLanesChangedV1);
  },
});
