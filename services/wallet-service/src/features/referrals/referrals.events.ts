import type { Tx } from '@farmx/database';
import type {
  EventEnvelope,
  OrderDeliveredV1,
  RefundProcessedV1,
  UserDeletedV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/**
 * wallet-service.loyalty, step 2 of 2 (after membership wrote the fact / refund in the same
 * transaction): qualify, claw back, cancel. Locks one referral row, then at most one points account.
 */
export const createReferralEventHandlers = ({
  referralsService,
}: Pick<Cradle, 'referralsService'>): EventHandlerMap => ({
  'order.delivered.v1': (event: EventEnvelope, tx: Tx) => {
    const d = event.data as OrderDeliveredV1;
    if (typeof d.orderId !== 'string' || typeof d.userId !== 'string') return Promise.resolve();
    return referralsService.onDeliveredInTx(tx, d, event.correlationId);
  },
  'payment.refund_processed.v1': (event: EventEnvelope, tx: Tx) =>
    referralsService.onRefundInTx(tx, event.data as RefundProcessedV1, event.correlationId),
  'user.deleted.v1': (event: EventEnvelope, tx: Tx) =>
    referralsService.onUserDeletedInTx(tx, (event.data as UserDeletedV1).userId),
});
