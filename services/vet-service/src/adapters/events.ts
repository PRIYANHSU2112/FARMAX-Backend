import { type Tx, claimInboxEvent, createOutboxSource, writeOutboxEvent } from '@farmx/database';
import {
  type EventEnvelope,
  OutboxRelay,
  VET_EVENT_SOURCE,
  type VetEventMap,
  type VetEventType,
  createInbox,
} from '@farmx/infra/events';
import { RabbitConsumer, RabbitPublisher } from '@farmx/infra/rabbitmq';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from './uuid.js';

/** Consumer queue (= inbox consumer name) and the routing keys vet-service listens to. */
export const VET_QUEUE = 'vet-service.events';
export const VET_BINDINGS = [
  'payment.vet_service_captured.v1',
  'payment.vet_service_failed.v1',
  'payment.vet_service_refunded.v1',
  // Rx checkouts + auto-repeat cycle orders (D-63 phase 6).
  'order.confirmed.v1',
  'order.paid.v1',
  'order.delivered.v1',
  'order.cancelled.v1',
  'order.failed.v1',
  'order.rejected.v1',
  // Farm owner / status changes: access is re-decided at once (#11 / #45).
  'farm.facts_changed.v1',
  // D-81: a linked vet account pending deletion / suspended / deleted → the vet is held / anonymized.
  'user.status_changed.v1',
  'user.deleted.v1',
];

/** Several features may handle one event type: they run in order inside the same inbox transaction. */
export const mergeHandlers = (...maps: EventHandlerMap[]): EventHandlerMap => {
  const out: EventHandlerMap = {};
  for (const map of maps)
    for (const [type, fn] of Object.entries(map)) {
      if (fn === undefined) continue;
      const prev = out[type];
      out[type] =
        prev === undefined
          ? fn
          : async (event, tx) => {
              await prev(event, tx);
              await fn(event, tx);
            };
    }
  return out;
};

export type EventHandlerMap = Partial<
  Record<string, (event: EventEnvelope, tx: Tx) => Promise<void>>
>;

/** Transactional outbox write of a vet event (commits with the change, or not at all). */
export const emitVetEvent = async <T extends VetEventType>(
  tx: Tx,
  type: T,
  data: VetEventMap[T],
  correlationId: string,
  causationId?: string,
): Promise<void> => {
  const envelope: EventEnvelope = {
    id: uuidv7(),
    type,
    version: Number(type.slice(type.lastIndexOf('.v') + 2)),
    occurredAt: new Date().toISOString(),
    source: VET_EVENT_SOURCE,
    correlationId,
    ...(causationId === undefined ? {} : { causationId }),
    data,
  };
  await writeOutboxEvent(tx, envelope);
};

/**
 * Outbox relay (vet events → RabbitMQ) + one durable consumer queue (payment outcomes of vet
 * fees). Each event runs inside the inbox transaction, so a redelivered event is a no-op.
 * Started by server.ts only (never in tests: they call the handlers directly).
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
    const handle = createInbox<Tx>({
      consumer: VET_QUEUE,
      runInTransaction,
      claim: claimInboxEvent,
      handlers: mergeHandlers(
        this.cradle.consultationEventHandlers,
        this.cradle.dispensingEventHandlers,
        this.cradle.repeatsEventHandlers,
        this.cradle.labsEventHandlers,
        this.cradle.chatEventHandlers,
        this.cradle.vetsEventHandlers,
        this.cradle.applicationsEventHandlers,
      ),
    });
    this.consumer = new RabbitConsumer({
      url: config.RABBITMQ_URL,
      queue: VET_QUEUE,
      bindings: VET_BINDINGS,
      handle,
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
