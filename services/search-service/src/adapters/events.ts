import { type Tx, claimInboxEvent } from '@farmx/database';
import { type EventEnvelope, createInbox } from '@farmx/infra/events';
import { RabbitConsumer } from '@farmx/infra/rabbitmq';
import type { Cradle } from '@fastify/awilix';

/** Consumer queue (= inbox consumer name) and the routing keys search-service listens to. */
export const SEARCH_QUEUE = 'search-service.events';
export const SEARCH_BINDINGS = [
  // Products, medicines, diseases (D-66 adds product.updated + product.disease_changed).
  'product.variant_created.v1',
  'product.variant_updated.v1',
  'product.variant_deactivated.v1',
  'product.published.v1',
  'product.suspended.v1',
  'product.rating_changed.v1',
  'product.updated.v1',
  'product.disease_changed.v1',
  // Warehouses and stock.
  'warehouse.upserted.v1',
  'warehouse.stock_changed.v1',
  'warehouse.stock_cutover.v1',
  // Orders.
  'order.placed.v1',
  'order.paid.v1',
  'order.confirmed.v1',
  'order.rejected.v1',
  'order.cancelled.v1',
  'order.failed.v1',
  'order.delivered.v1',
  'order.delivery_updated.v1',
  // Prescriptions.
  'vet.prescription_issued.v1',
  // Privacy: the user's search history is anonymised; assistant conversations are deleted.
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

/**
 * One durable consumer queue. Each event runs inside the inbox transaction (dedupe by event id),
 * and its handlers only write task rows: no HTTP, no OpenSearch inside the tx.
 * Started by server.ts only (never in tests).
 */
export class EventsRuntime {
  private consumer: RabbitConsumer | undefined;

  constructor(private readonly cradle: Cradle) {}

  /** The inbox handler (tests call it directly with a fake envelope). */
  handler() {
    return createInbox<Tx>({
      consumer: SEARCH_QUEUE,
      runInTransaction: this.cradle.runInTransaction,
      claim: claimInboxEvent,
      handlers: combineHandlers(
        this.cradle.indexingEventHandlers,
        this.cradle.searchEventHandlers,
        this.cradle.assistantEventHandlers,
      ),
    });
  }

  start(): void {
    const { config, logger } = this.cradle;
    this.consumer = new RabbitConsumer({
      url: config.RABBITMQ_URL,
      queue: SEARCH_QUEUE,
      bindings: SEARCH_BINDINGS,
      handle: this.handler(),
      logger,
    });
    void this.consumer.start();
  }

  async stop(): Promise<void> {
    await this.consumer?.close();
  }
}
