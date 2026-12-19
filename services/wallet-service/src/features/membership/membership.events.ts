import type { Tx } from '@farmx/database';
import type {
  EventEnvelope,
  OrderDeliveredV1,
  OrderStockReleaseV1,
  RefundProcessedV1,
  UserDeletedV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/**
 * wallet-service.loyalty, step 1 of 2 (referrals run next in the same transaction): delivered →
 * insert-once fact, refund → insert-once refund row, user.deleted → CLOSED; rejected / cancelled /
 * failed → the order's monthly free delivery is given back (D-80).
 */
export const createMembershipEventHandlers = ({
  membershipService,
  membershipBenefitsService,
  logger,
}: Pick<Cradle, 'membershipService' | 'membershipBenefitsService' | 'logger'>): EventHandlerMap => {
  /** D-80: an order that will not be delivered gives its monthly free delivery back. */
  const giveBackDelivery = async (event: EventEnvelope, tx: Tx) => {
    const d = event.data as OrderStockReleaseV1;
    if (d.scope === 'FULL')
      await membershipBenefitsService.release({ type: 'FREE_FREIGHT', refId: d.orderId }, tx);
  };
  return {
    'order.rejected.v1': giveBackDelivery,
    'order.cancelled.v1': giveBackDelivery,
    'order.failed.v1': giveBackDelivery,
    'order.delivered.v1': (event: EventEnvelope, tx: Tx) => {
      const d = event.data as OrderDeliveredV1;
      if (typeof d.orderId !== 'string' || typeof d.userId !== 'string') {
        logger.warn({ eventId: event.id }, 'malformed order.delivered.v1 ignored (membership)');
        return Promise.resolve();
      }
      return membershipService.recordDeliveredInTx(tx, d);
    },
    'payment.refund_processed.v1': (event: EventEnvelope, tx: Tx) =>
      membershipService.recordRefundInTx(
        tx,
        event.data as RefundProcessedV1,
        new Date(event.occurredAt),
      ),
    'user.deleted.v1': (event: EventEnvelope, tx: Tx) =>
      membershipService.closeInTx(tx, (event.data as UserDeletedV1).userId, event.correlationId),
  };
};
