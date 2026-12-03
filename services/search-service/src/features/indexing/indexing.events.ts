import type {
  DiseaseChangedV1,
  OrderPlacedV1,
  ProductStatusChangedV1,
  ProductUpdatedV1,
  RatingChangedV1,
  VariantDeactivatedV1,
  VariantFactsV1,
  VetPrescriptionIssuedV1,
  WarehouseStockChangedV1,
  WarehouseStockCutoverV1,
  WarehouseUpsertedV1,
} from '@farmx/infra/events';

import type { EventHandlerMap } from '../../adapters/events.js';
import type { EntityTaskType, IndexingRepository } from './indexing.repository.js';

/** Every order event carries `orderId`. */
const ORDER_EVENTS = [
  'order.placed.v1',
  'order.paid.v1',
  'order.confirmed.v1',
  'order.rejected.v1',
  'order.cancelled.v1',
  'order.failed.v1',
  'order.delivered.v1',
  'order.delivery_updated.v1',
] as const;

/**
 * Event → index tasks (D-66). Each handler runs in the inbox transaction and only upserts task
 * rows; the worker re-reads the owner afterwards, so the event payload is a trigger, never data.
 */
export const indexingEventHandlers = (repo: IndexingRepository): EventHandlerMap => {
  const task =
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- types each payload
    <T>(type: EntityTaskType, ids: (data: T) => string[]): EventHandlerMap[string] =>
      (event, tx) =>
        repo.enqueue(type, ids(event.data as T), tx);
  return {
    'product.variant_created.v1': task<VariantFactsV1>('PRODUCT', (d) => [d.productId]),
    'product.variant_updated.v1': task<VariantFactsV1>('PRODUCT', (d) => [d.productId]),
    'product.variant_deactivated.v1': task<VariantDeactivatedV1>('PRODUCT', (d) => [d.productId]),
    'product.published.v1': task<ProductStatusChangedV1>('PRODUCT', (d) => [d.productId]),
    'product.suspended.v1': task<ProductStatusChangedV1>('PRODUCT', (d) => [d.productId]),
    'product.rating_changed.v1': task<RatingChangedV1>('PRODUCT', (d) => [d.productId]),
    'product.updated.v1': task<ProductUpdatedV1>('PRODUCT', (d) => [d.productId]),
    'product.disease_changed.v1': task<DiseaseChangedV1>('DISEASE', (d) => [d.diseaseId]),
    'warehouse.upserted.v1': task<WarehouseUpsertedV1>('WAREHOUSE', (d) => [d.warehouseId]),
    'warehouse.stock_changed.v1': task<WarehouseStockChangedV1>('STOCK', (d) =>
      d.lines.map((l) => `${d.warehouseId}:${l.variantId}`),
    ),
    // The whole stock picture moved (inventory ↔ WMS cutover): rebuild the inventory index.
    'warehouse.stock_cutover.v1': async (event, tx) => {
      const { phase } = event.data as WarehouseStockCutoverV1;
      if (phase === 'ACTIVE' || phase === 'ROLLED_BACK') await repo.requestReindex('inventory', tx);
    },
    ...Object.fromEntries(
      ORDER_EVENTS.map((type) => [
        type,
        task<Pick<OrderPlacedV1, 'orderId'>>('ORDER', (d) => [d.orderId]),
      ]),
    ),
    'vet.prescription_issued.v1': task<VetPrescriptionIssuedV1>('PRESCRIPTION', (d) => [d.rxId]),
  };
};
