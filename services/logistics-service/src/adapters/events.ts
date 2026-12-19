import { type Tx, claimInboxEvent, createOutboxSource, writeOutboxEvent } from '@farmx/database';
import {
  type EventEnvelope,
  LOGISTICS_EVENT_SOURCE,
  type LogisticsEventMap,
  type LogisticsEventType,
  OutboxRelay,
  createInbox,
} from '@farmx/infra/events';
import { RabbitConsumer, RabbitPublisher } from '@farmx/infra/rabbitmq';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from './uuid.js';

/** Consumer queue (= inbox consumer name) and the routing keys logistics-service listens to. */
export const LOGISTICS_QUEUE = 'logistics-service.events';
export const LOGISTICS_BINDINGS = [
  // Fleet master (warehouse-service): driver / vehicle / trip projections.
  'dispatch.driver_changed.v1',
  'dispatch.vehicle_changed.v1',
  'dispatch.trip_changed.v1',
  // Asset returns confirmed by the warehouse (lost shippers → statement deductions).
  'dispatch.trip_assets_reconciled.v1',
  // D-80 delivery lanes: warehouse master + PIN coverage (warehouse-service).
  'warehouse.upserted.v1',
  'warehouse.coverage_replaced.v1',
  // payment-service: penny-drop results and payout status (D-67 Phase 6).
  'payout.fund_account_status_changed.v1',
  'payout.status_changed.v1',
  // DPDP: anonymise the driver profile, delete documents and photos.
  'user.deleted.v1',
];

export type EventHandler = (event: EventEnvelope, tx: Tx) => Promise<void>;
export type EventHandlerMap = Partial<Record<string, EventHandler>>;

/** Several features consume the same event: their handlers run in turn, in the same tx. */
export const combineHandlers = (...maps: EventHandlerMap[]): EventHandlerMap => {
  const out: EventHandlerMap = {};
  for (const m of maps)
    for (const [type, h] of Object.entries(m)) {
      if (h === undefined) continue;
      const prev = out[type];
      out[type] =
        prev === undefined
          ? h
          : async (e, tx) => {
              await prev(e, tx);
              await h(e, tx);
            };
    }
  return out;
};

/** Transactional outbox write of a logistics event (commits with the change it describes). */
export const emitLogisticsEvent = async <T extends LogisticsEventType>(
  tx: Tx,
  type: T,
  data: LogisticsEventMap[T],
  correlationId: string,
): Promise<void> => {
  const envelope: EventEnvelope = {
    id: uuidv7(),
    type,
    version: Number(type.slice(type.lastIndexOf('.v') + 2)),
    occurredAt: new Date().toISOString(),
    source: LOGISTICS_EVENT_SOURCE,
    correlationId,
    data,
  };
  await writeOutboxEvent(tx, envelope);
};

/**
 * Outbox relay (logistics events → RabbitMQ) + one durable consumer queue (fleet + auth events).
 * Each event runs inside the inbox transaction, so a redelivered event is a no-op.
 * Handler order matters: drivers (projection) → documents (eligibility) → trips → custody → bank →
 * statements.
 * Started by server.ts only (never in tests).
 */
export class EventsRuntime {
  private relay: OutboxRelay | undefined;
  private publisher: RabbitPublisher | undefined;
  private consumer: RabbitConsumer | undefined;

  constructor(private readonly cradle: Cradle) {}

  /** The inbox handler (tests call it directly with a fake envelope). */
  handler() {
    return createInbox<Tx>({
      consumer: LOGISTICS_QUEUE,
      runInTransaction: this.cradle.runInTransaction,
      claim: claimInboxEvent,
      handlers: combineHandlers(
        this.cradle.driversEventHandlers,
        this.cradle.documentsEventHandlers,
        this.cradle.tripsEventHandlers,
        this.cradle.custodyEventHandlers,
        this.cradle.bankEventHandlers,
        this.cradle.statementsEventHandlers,
        this.cradle.deliveryRatesEventHandlers,
      ),
    });
  }

  start(): void {
    const { config, logger, db } = this.cradle;
    this.publisher = new RabbitPublisher(config.RABBITMQ_URL, logger);
    this.relay = new OutboxRelay({
      source: createOutboxSource(db),
      publisher: this.publisher,
      logger,
    });
    this.relay.start();
    this.consumer = new RabbitConsumer({
      url: config.RABBITMQ_URL,
      queue: LOGISTICS_QUEUE,
      bindings: LOGISTICS_BINDINGS,
      handle: this.handler(),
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
