import { type Tx, claimInboxEvent, createOutboxSource, writeOutboxEvent } from '@farmx/database';
import {
  type EventEnvelope,
  OutboxRelay,
  VENDOR_EVENT_SOURCE,
  type VendorEventMap,
  type VendorEventType,
  createInbox,
} from '@farmx/infra/events';
import { RabbitConsumer, RabbitPublisher } from '@farmx/infra/rabbitmq';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from './uuid.js';

/** Consumer queue (= inbox consumer name) and the warehouse events vendor-service listens to. */
export const VENDOR_QUEUE = 'vendor-service.events';
export const VENDOR_BINDINGS = [
  'warehouse.title_transferred.v1',
  'warehouse.title_reversed.v1',
  // D-84: a payable falls due when its goods are delivered.
  'shipment.status_changed.v1',
  'warehouse.vendor_charge_raised.v1',
  // D-79 P6: gate paper checks, vendor PO changes and GRNs → vendor notices.
  'warehouse.vendor_documents_checked.v1',
  'warehouse.vendor_po_changed.v1',
  'warehouse.grn_posted.v1',
  // D-79 P7: damage incidents → vendor notices.
  'warehouse.vendor_damage_changed.v1',
];

export type EventHandlerMap = Partial<
  Record<string, (event: EventEnvelope, tx: Tx) => Promise<void>>
>;

/** Transactional outbox write of a vendor-service event (commits with the change, or not at all). */
export const emitVendorEvent = async <T extends VendorEventType>(
  tx: Tx,
  type: T,
  data: VendorEventMap[T],
  correlationId: string,
): Promise<void> => {
  const envelope: EventEnvelope = {
    id: uuidv7(),
    type,
    version: Number(type.slice(type.lastIndexOf('.v') + 2)),
    occurredAt: new Date().toISOString(),
    source: VENDOR_EVENT_SOURCE,
    correlationId,
    data,
  };
  await writeOutboxEvent(tx, envelope);
};

/**
 * Outbox relay (vendor events → RabbitMQ) + the consumer (title events → payables, vendor charges →
 * deductions). Each event runs inside the inbox transaction, so a redelivery is a no-op.
 * Started by server.ts only.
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
      queue: VENDOR_QUEUE,
      bindings: VENDOR_BINDINGS,
      handle: createInbox<Tx>({
        consumer: VENDOR_QUEUE,
        runInTransaction,
        claim: claimInboxEvent,
        handlers: {
          ...this.cradle.settlementPayables.eventHandlers(),
          ...this.cradle.settlementDeductions.eventHandlers(),
          ...this.cradle.purchaseOrdersService.eventHandlers(),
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
