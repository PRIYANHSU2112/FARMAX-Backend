import type { Tx } from '@farmx/database';
import type {
  EventEnvelope,
  LogisticsDeliveryLanesChangedV1,
  LogisticsDeliveryRatesPublishedV1,
  VariantDeactivatedV1,
  VariantFactsV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/** product events → `inventory_variant_projections`; D-80 P5 rates + lanes (inbox transaction). */
export const createProjectionEventHandlers = ({
  projectionsRepository: repo,
  deliveryCostRepository: delivery,
}: Pick<Cradle, 'projectionsRepository' | 'deliveryCostRepository'>): EventHandlerMap => {
  const facts = async (event: EventEnvelope, tx: Tx) => {
    const d = event.data as VariantFactsV1;
    await repo.upsertVariant(
      tx,
      {
        variantId: d.variantId,
        productId: d.productId,
        sku: d.sku,
        name: `${d.productName} ${d.variantName}`.trim().slice(0, 250),
        isActive: d.isActive,
        temperatureClass: d.temperatureClass,
        // Older events may lack the category fields (Partial: read defensively).
        rootCategoryId:
          (d as Partial<VariantFactsV1>).categoryPath?.[0] ??
          (d as Partial<VariantFactsV1>).categoryId ??
          null,
        weightGrams: d.weightGrams ?? null,
        lengthMm: d.lengthMm ?? null,
        widthMm: d.widthMm ?? null,
        heightMm: d.heightMm ?? null,
      },
      d.version,
      new Date(event.occurredAt),
    );
  };
  return {
    'product.variant_created.v1': facts,
    'product.variant_updated.v1': facts,
    'product.variant_deactivated.v1': async (event, tx) => {
      const d = event.data as VariantDeactivatedV1;
      await repo.deactivate(tx, d.variantId, d.version, new Date(event.occurredAt));
    },
    'logistics.delivery_rates_published.v1': async (event, tx) => {
      const d = event.data as LogisticsDeliveryRatesPublishedV1;
      await delivery.applyRates(tx, d.version, new Date(d.publishedAt), d.rates);
    },
    'logistics.delivery_lanes_changed.v1': async (event, tx) => {
      await delivery.applyLaneChunk(tx, event.data as LogisticsDeliveryLanesChangedV1);
    },
  };
};
