/**
 * Event contracts PUBLISHED by logistics-service (D-67, driver app). Producer-owned,
 * docs/event-contracts.md. Ids and codes only: never names, phones or document numbers.
 * Consumers:
 *  - warehouse-service: `eligibility_changed` (trip assignment / depart guards).
 *  - warehouse-service: `trip_response` (dispatch board: accepted / declined), `custody_changed`
 *    (ACCEPTED pickup custody → trip custody + assets ISSUED).
 *  - notification-service: `document_status_changed` (driver notices), `trip_response` (declines).
 *  - order-service: `delivery_rates_published`, `delivery_lanes_changed` (D-80 delivery fee).
 */
import type { DeliveryRates } from '../../delivery/index.js';
import type { EventEnvelope } from '../envelope.js';

export const LOGISTICS_EVENT_SOURCE = 'logistics-service';

export const LOGISTICS_EVENTS = {
  eligibilityChanged: 'logistics.eligibility_changed.v1',
  documentStatusChanged: 'logistics.document_status_changed.v1',
  tripResponse: 'logistics.trip_response.v1',
  custodyChanged: 'logistics.custody_changed.v1',
  exceptionRaised: 'logistics.exception_raised.v1',
  statementStatusChanged: 'logistics.statement_status_changed.v1',
  bankAccountStatusChanged: 'logistics.bank_account_status_changed.v1',
  tripAssigned: 'logistics.trip_assigned.v1',
  deliveryRatesPublished: 'logistics.delivery_rates_published.v1',
  deliveryLanesChanged: 'logistics.delivery_lanes_changed.v1',
} as const;

export type LogisticsEventType = (typeof LOGISTICS_EVENTS)[keyof typeof LOGISTICS_EVENTS];

/**
 * Whether a driver or vehicle may be put on a trip (keep the highest `version` per subject).
 * `coldEligible` = may also carry cold-chain shipments. `reasons` are codes such as
 * `DRIVING_LICENCE_EXPIRED`, `PUC_MISSING`, `COLD_CHAIN_TRAINING_EXPIRED`.
 */
export interface LogisticsEligibilityChangedV1 {
  subjectType: 'DRIVER' | 'VEHICLE';
  subjectId: string;
  eligible: boolean;
  coldEligible: boolean;
  reasons: string[];
  /** Earliest expiry among the documents that make it eligible (null = none dated). */
  validUntil: string | null;
  version: number;
}

/** What happened to a driver / vehicle document (driver notices). */
export type LogisticsDocumentChangeV1 =
  'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'DUE_SOON' | 'EXPIRED';

export interface LogisticsDocumentStatusChangedV1 {
  documentId: string;
  ownerType: 'DRIVER' | 'VEHICLE';
  ownerId: string;
  /** The driver's auth user to notify (null = vehicle without a driver app user). */
  userId: string | null;
  docType: string;
  change: LogisticsDocumentChangeV1;
  validUntil: string | null;
}

/**
 * The app driver accepted or declined a trip assignment. Applies only while the trip still has
 * this driver and `assignmentVersion` (a reassignment makes it stale).
 */
export interface LogisticsTripResponseV1 {
  tripId: string;
  driverId: string;
  assignmentVersion: number;
  response: 'ACCEPTED' | 'DECLINED';
  /** Decline reason (null for ACCEPTED). */
  reason: string | null;
  at: string;
}

/**
 * Pickup / drop custody moved. Warehouse applies ACCEPTED (PICKUP) only while the trip still has
 * this driver, vehicle and `assignmentVersion` and has not departed.
 */
export interface LogisticsCustodyChangedV1 {
  custodyId: string;
  tripId: string;
  kind: 'PICKUP' | 'DROP';
  /** Origin (PICKUP) or destination (DROP) warehouse. */
  stopRef: string;
  status: 'SUBMITTED' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED';
  driverId: string;
  vehicleId: string | null;
  assignmentVersion: number;
  /** Packages handed over (ACCEPTED). */
  packageIds: string[];
  /** The driver's app login (notifications; absent from older producers). */
  userId?: string | null;
  at: string;
}

/** A control-tower exception was raised (notification-service alerts LOG / the node). */
export interface LogisticsExceptionRaisedV1 {
  exceptionId: string;
  type: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  refType: string;
  refId: string;
  warehouseId: string | null;
  driverId: string | null;
  tripId: string | null;
  shipmentId: string | null;
}

/** D-67 Phase 6: a daily earning statement changed status (wallet push, finance alerts). */
/** D-67 Phase 8: a trip was assigned to an app driver (push: "New trip"). */
export interface LogisticsTripAssignedV1 {
  tripId: string;
  tripNo: string;
  driverId: string;
  userId: string;
  warehouseId: string;
  plannedDepartAt: string | null;
  at: string;
}

export interface LogisticsStatementStatusChangedV1 {
  statementId: string;
  driverId: string;
  /** The driver's app login (null: no app / deleted) — notifications. */
  userId: string | null;
  /** Shift date (YYYY-MM-DD, Asia/Kolkata). */
  date: string;
  /** The statement's status, or PAYMENT_RETURNED: the bank sent a payment back (it is due again). */
  status: string;
  payablePaise: number;
  at: string;
}

/** D-67 Phase 6: a driver bank account moved (verified, change awaiting approval, approved …). */
export interface LogisticsBankAccountStatusChangedV1 {
  bankAccountId: string;
  driverId: string;
  userId: string | null;
  status: string;
  isChange: boolean;
  at: string;
}

/**
 * D-80: a delivery rate version was approved (maker-checker). The full snapshot; versions only go
 * up and a published version never changes, so consumers keep every version (an order is repriced
 * with its own version on a partial cancel).
 */
export interface LogisticsDeliveryRatesPublishedV1 {
  version: number;
  publishedAt: string;
  rates: DeliveryRates;
}

/** One lane: road km + days from a warehouse to a PIN (`estimated` = district average km). */
export interface DeliveryLaneV1 {
  pinCode: string;
  roadKm: number;
  deliveryDays: number;
  outOfRoutePaise: number;
  estimated: boolean;
}

/**
 * D-80: the complete lane set of a warehouse at `laneVersion` (own counter per warehouse), sent in
 * `of` chunks of ≤ 1,000 lanes. Upsert rows when the version is newer; record each
 * (warehouseId, laneVersion, chunk) once; when the distinct chunks received = `of`, delete the
 * warehouse's rows of older versions. Chunks may arrive in any order or twice.
 */
export interface LogisticsDeliveryLanesChangedV1 {
  warehouseId: string;
  laneVersion: number;
  chunk: number;
  of: number;
  lanes: DeliveryLaneV1[];
}

export interface LogisticsEventMap {
  'logistics.eligibility_changed.v1': LogisticsEligibilityChangedV1;
  'logistics.document_status_changed.v1': LogisticsDocumentStatusChangedV1;
  'logistics.trip_response.v1': LogisticsTripResponseV1;
  'logistics.custody_changed.v1': LogisticsCustodyChangedV1;
  'logistics.exception_raised.v1': LogisticsExceptionRaisedV1;
  'logistics.statement_status_changed.v1': LogisticsStatementStatusChangedV1;
  'logistics.bank_account_status_changed.v1': LogisticsBankAccountStatusChangedV1;
  'logistics.trip_assigned.v1': LogisticsTripAssignedV1;
  'logistics.delivery_rates_published.v1': LogisticsDeliveryRatesPublishedV1;
  'logistics.delivery_lanes_changed.v1': LogisticsDeliveryLanesChangedV1;
}

export type LogisticsEvent<T extends LogisticsEventType = LogisticsEventType> = EventEnvelope<
  T,
  LogisticsEventMap[T]
>;
