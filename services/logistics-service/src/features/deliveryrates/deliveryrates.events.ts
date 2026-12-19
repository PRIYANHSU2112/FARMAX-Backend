import type { WarehouseCoverageReplacedV1, WarehouseUpsertedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/** D-80: warehouse master + PIN coverage → the read models delivery lanes are built from. */
export const createDeliveryRatesEventHandlers = ({
  deliveryRatesService: svc,
}: Pick<Cradle, 'deliveryRatesService'>): EventHandlerMap => ({
  'warehouse.upserted.v1': async (e, tx) => {
    await svc.applyWarehouse(tx, e.data as WarehouseUpsertedV1);
  },
  'warehouse.coverage_replaced.v1': async (e, tx) => {
    await svc.applyCoverage(tx, e.data as WarehouseCoverageReplacedV1);
  },
});
