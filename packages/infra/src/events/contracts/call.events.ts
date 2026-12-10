/**
 * Event contracts of call-service (Book a Sales Call, D-53). Defined ahead of its producer: the
 * booking confirm step is not built yet. Consumer: ads-service (lead precedence + cost per lead).
 */
import type { EventEnvelope } from '../envelope.js';

export const CALL_EVENTS = {
  bookingCreated: 'call.booking_created.v1',
} as const;

export type CallEventType = (typeof CALL_EVENTS)[keyof typeof CALL_EVENTS];

/** A customer booked a sales call (a lead). Ids only. */
export interface CallBookingCreatedV1 {
  bookingId: string;
  userId: string;
  /** The product the call is about, when it started from a product. */
  productId: string | null;
  createdAt: string;
}

export interface CallEventMap {
  'call.booking_created.v1': CallBookingCreatedV1;
}

export type CallEvent<T extends CallEventType = CallEventType> = EventEnvelope<T, CallEventMap[T]>;
