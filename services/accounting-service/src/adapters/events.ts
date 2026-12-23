import { type Tx, claimInboxEvent } from '@farmx/database';
import { type EventEnvelope, createInbox } from '@farmx/infra/events';
import { RabbitConsumer } from '@farmx/infra/rabbitmq';
import type { Cradle } from '@fastify/awilix';

/** Consumer queue (= inbox consumer name). */
export const ACCOUNTING_QUEUE = 'accounting-service.events';

export type EventHandlerMap = Partial<
  Record<string, (event: EventEnvelope, tx: Tx) => Promise<void>>
>;

/**
 * Money events of the other services. An event only says "something changed there": it starts a read
 * of that source a moment later, so a record posts within seconds and always from its owner's data.
 * A lost event is made good by the hourly read. Started by server.ts only.
 */
export class EventsRuntime {
  private consumer: RabbitConsumer | undefined;

  constructor(private readonly cradle: Cradle) {}

  start(): void {
    const { config, logger, runInTransaction, syncService } = this.cradle;
    const handlers = syncService.eventHandlers();
    this.consumer = new RabbitConsumer({
      url: config.RABBITMQ_URL,
      queue: ACCOUNTING_QUEUE,
      bindings: Object.keys(handlers),
      handle: createInbox<Tx>({
        consumer: ACCOUNTING_QUEUE,
        runInTransaction,
        claim: claimInboxEvent,
        handlers,
      }),
      logger,
    });
    void this.consumer.start();
  }

  async stop(): Promise<void> {
    await this.consumer?.close();
  }
}
