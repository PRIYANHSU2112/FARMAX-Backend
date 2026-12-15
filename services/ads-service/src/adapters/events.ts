import { type Tx, claimInboxEvent, createOutboxSource, writeOutboxEvent } from '@farmx/database';
import {
  ADS_EVENT_SOURCE,
  type AdsEventMap,
  type AdsEventType,
  type EventEnvelope,
  OutboxRelay,
  createInbox,
} from '@farmx/infra/events';
import { RabbitConsumer, RabbitPublisher } from '@farmx/infra/rabbitmq';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from './uuid.js';

/** Consumer queue (= inbox consumer name) and the routing keys ads-service listens to. */
export const ADS_QUEUE = 'ads-service.events';
export const ADS_BINDINGS = [
  'payment.ads_captured.v1',
  'payment.ads_failed.v1',
  'payment.ads_refunded.v1',
  // serving: pack read model + targeting cache
  'inventory.availability_changed.v1',
  'product.published.v1',
  'product.suspended.v1',
  'product.variant_deactivated.v1',
  'quality.batch_recalled.v1',
  'pricing.price_changed.v1',
  'farm.facts_changed.v1',
  // tracking: attribution, leads, DPDP forget
  'order.confirmed.v1',
  'order.cancelled.v1',
  'order.rejected.v1',
  'call.booking_created.v1',
  'user.deleted.v1',
  // Insights day counters: marketplace GMV (take rate), ad support tickets.
  'order.paid.v1',
  'support.ticket_created.v1',
  // D-79: vendor identity (legal name, GSTIN, licences, coverage, KYC) of linked advertisers.
  'vendor.profile_updated.v1',
];

export type EventHandlerMap = Partial<
  Record<string, (event: EventEnvelope, tx: Tx) => Promise<void>>
>;

/** Transactional outbox write of an ads event (commits with the change, or not at all). */
export const emitAdsEvent = async <T extends AdsEventType>(
  tx: Tx,
  type: T,
  data: AdsEventMap[T],
  correlationId: string,
): Promise<void> => {
  // D-79: vendor notices are addressed by vendorId (VENDOR grants hold the vendor id once linked);
  // an unlinked advertiser keeps its own id, which is what its grants still name.
  const advertiserId = (data as { advertiserId?: unknown }).advertiserId;
  let payload: object = data;
  if (typeof advertiserId === 'string') {
    const [row] = await tx.$queryRaw<{ vendorId: string | null }[]>`SELECT "vendorId" FROM "ad_advertisers" WHERE "id" = ${advertiserId}::uuid`;
    payload = { ...data, vendorId: row?.vendorId ?? advertiserId };
  }
  const envelope: EventEnvelope = {
    id: uuidv7(),
    type,
    version: Number(type.slice(type.lastIndexOf('.v') + 2)),
    occurredAt: new Date().toISOString(),
    source: ADS_EVENT_SOURCE,
    correlationId,
    data: payload,
  };
  await writeOutboxEvent(tx, envelope);
};

/**
 * Outbox relay (ads events → RabbitMQ) + the consumer (payment outcomes, pack / farm facts, orders,
 * leads, user deletion). Each event runs inside
 * the inbox transaction, so a redelivered event is a no-op. Started by server.ts only.
 */
export class EventsRuntime {
  private relay: OutboxRelay | undefined;
  private publisher: RabbitPublisher | undefined;
  private consumer: RabbitConsumer | undefined;

  constructor(private readonly cradle: Cradle) {}

  start(): void {
    const { config, logger, db, runInTransaction } = this.cradle;
    this.publisher = new RabbitPublisher(config.RABBITMQ_URL, logger);
    this.relay = new OutboxRelay({
      source: createOutboxSource(db),
      publisher: this.publisher,
      logger,
    });
    this.relay.start();
    this.consumer = new RabbitConsumer({
      url: config.RABBITMQ_URL,
      queue: ADS_QUEUE,
      bindings: ADS_BINDINGS,
      handle: createInbox<Tx>({
        consumer: ADS_QUEUE,
        runInTransaction,
        claim: claimInboxEvent,
        handlers: {
          ...this.cradle.paymentsService.eventHandlers(),
          ...this.cradle.servingService.eventHandlers(),
          ...this.cradle.trackingService.eventHandlers(),
          ...this.cradle.insightsService.eventHandlers(),
          ...this.cradle.advertiserVendorLink.eventHandlers(),
        },
      }),
      logger,
    });
    void this.consumer.start();
  }

  async stop(): Promise<void> {
    await this.relay?.stop();
    await this.consumer?.close();
    await this.publisher?.close();
  }
}
