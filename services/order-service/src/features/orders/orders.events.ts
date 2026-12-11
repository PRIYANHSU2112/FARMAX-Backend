import type {
  AdsAttributionChangedV1,
  EventEnvelope,
  PaymentCapturedV1,
  PaymentExpiredV1,
  PaymentFailedV1,
  RefundFailedV1,
  RefundInitiatedV1,
  RefundProcessedV1,
  ReservationCommittedV1,
  ReservationRejectedV1,
  ReservationReleasedV1,
  ShipmentStatusChangedV1,
  SupportTicketCreatedV1,
  VetConsultationStatusChangedV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/** payment + inventory events → order lifecycle (inside the inbox transaction). */
export const createOrderEventHandlers = ({
  orderLifecycle: life,
  transactionsService: ledger,
  invoicesService: invoices,
  ordersMetricsRepository: metrics,
  cartService: cart,
}: Pick<
  Cradle,
  | 'orderLifecycle'
  | 'transactionsService'
  | 'invoicesService'
  | 'ordersMetricsRepository'
  | 'cartService'
>): EventHandlerMap => {
  const ctx = (e: EventEnvelope) => ({ correlationId: e.correlationId, causationId: e.id });
  return {
    // Money events: the ledger row is written first (idempotent by key, same transaction), so it
    // exists exactly when the event was processed, whatever the lifecycle then decides.
    'payment.captured.v1': async (e, tx) => {
      await ledger.recordCapture(tx, e);
      await life.onPaymentCaptured(tx, e.data as PaymentCapturedV1, ctx(e));
    },
    'payment.failed.v1': (e, tx) => life.onPaymentFailed(tx, e.data as PaymentFailedV1),
    'payment.expired.v1': (e, tx) => life.onPaymentExpired(tx, e.data as PaymentExpiredV1, ctx(e)),
    'payment.refund_initiated.v1': (e, tx) =>
      life.onRefundInitiated(tx, e.data as RefundInitiatedV1),
    'payment.refund_processed.v1': async (e, tx) => {
      await ledger.recordRefund(tx, e);
      await life.onRefundProcessed(tx, e.data as RefundProcessedV1);
    },
    'payment.refund_failed.v1': (e, tx) => life.onRefundFailed(tx, e.data as RefundFailedV1),
    'inventory.reservation_committed.v1': (e, tx) =>
      life.onReservationCommitted(tx, e.data as ReservationCommittedV1, ctx(e)),
    'inventory.reservation_rejected.v1': (e, tx) =>
      life.onReservationRejected(tx, e.data as ReservationRejectedV1, ctx(e)),
    'inventory.reservation_released.v1': (e, tx) =>
      life.onReservationReleased(tx, e.data as ReservationReleasedV1),
    // F1 (D-57b): the order status follows its shipments. D-61: a CANCELLED shipment's active
    // invoice is voided by a full credit note in the same transaction (order row already locked
    // by onShipmentStatus; idempotent, so repeated snapshots are harmless).
    'shipment.status_changed.v1': async (e, tx) => {
      const d = e.data as ShipmentStatusChangedV1;
      await life.onShipmentStatus(tx, d, ctx(e));
      const cancelled = d.orderShipments
        .filter((s) => s.status === 'CANCELLED')
        .map((s) => s.shipmentId);
      if (cancelled.length > 0) await invoices.voidCancelledShipments(tx, d.orderId, cancelled);
    },
    // D-76 K9: an order that needed a support ticket is not self-service.
    'support.ticket_created.v1': async (e, tx) => {
      const d = e.data as SupportTicketCreatedV1;
      if (d.orderId != null)
        await metrics.linkTicket(tx, d.orderId, d.ticketId, new Date(e.occurredAt));
    },
    // D-76 #2: GMV by channel (AD_CLICK / SALES_CALL); the newest snapshot wins.
    'ads.attribution_changed.v1': async (e, tx) => {
      const d = e.data as AdsAttributionChangedV1;
      await metrics.setAdLines(tx, d.orderId, d.lines, new Date(e.occurredAt));
    },
    // D-76 #64: a consult booked about a blocked prescription-only item routes that block.
    'vet.consultation_status_changed.v1': async (e, tx) => {
      const d = e.data as VetConsultationStatusChangedV1;
      if (d.variantId != null && (d.to === 'BOOKED' || d.to === 'WAITING'))
        await cart.markRxRouted(
          tx,
          d.farmerUserId,
          d.variantId,
          d.consultationId,
          new Date(e.occurredAt),
        );
    },
  };
};
