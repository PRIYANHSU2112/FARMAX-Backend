/**
 * Event contracts PUBLISHED by warehouse-service (D-56): the warehouse master data and the PIN
 * coverage that drive allocation. Producer-owned, docs/event-contracts.md.
 * Consumers: inventory-service (read-only projection: `inventory_warehouses` +
 * `inventory_warehouse_coverage`, same ids). Both are full snapshots, applied only when the
 * version is newer than the stored one (out-of-order and duplicate deliveries are harmless).
 */
import type { RoutingFallbackV1, RoutingRuleV1 } from '../../routing/index.js';
import type { EventEnvelope } from '../envelope.js';

export const WAREHOUSE_EVENT_SOURCE = 'warehouse-service';

export const WAREHOUSE_EVENTS = {
  upserted: 'warehouse.upserted.v1',
  coverageReplaced: 'warehouse.coverage_replaced.v1',
  stockChanged: 'warehouse.stock_changed.v1',
  thresholdsChanged: 'warehouse.thresholds_changed.v1',
  stockCutover: 'warehouse.stock_cutover.v1',
  jobFailed: 'warehouse.job_failed.v1',
  /** D-57b (F1): shipment lifecycle; order-service derives the order status from it. */
  shipmentStatusChanged: 'shipment.status_changed.v1',
  /** D-57b: gate-out; inventory issues the reservation line (once per dispatchId). */
  shipmentDispatched: 'shipment.dispatched.v1',
  /** D-57b: an order was split across warehouses / backordered (customer notice). */
  shipmentSplitPlanned: 'shipment.split_planned.v1',
  /** D-57b W3.12: full routing snapshot (rules, fallback, throttles); inventory applies it at checkout. */
  routingRulesReplaced: 'warehouse.routing_rules_replaced.v1',
  /** D-60: a goods receipt (CN) was posted; quality-service projects batches + auto-samples. */
  receiptCreated: 'warehouse.receipt_created.v1',
  /** D-60: batches that left in a shipment (gate-out); quality-service keeps the buyer list. */
  shipmentBatches: 'warehouse.shipment_batches.v1',
  /** D-60: warehouse expanded a quality decision into one task per warehouse holding the batch. */
  qualityTasksPlanned: 'warehouse.quality_tasks_planned.v1',
  /** D-60: one warehouse task of a quality decision finished (done / no stock / failed / superseded). */
  qualityTaskUpdated: 'warehouse.quality_task_updated.v1',
  /** D-62: an inbound gate entry changed status (W6 receiving, analytics, alerts consume later). */
  gateEntryStatusChanged: 'gate_entry.status_changed.v1',
  /** D-67: driver master snapshot (logistics-service projection). Ids and codes only. */
  driverChanged: 'dispatch.driver_changed.v1',
  /** D-67: vehicle master snapshot (logistics-service projection). */
  vehicleChanged: 'dispatch.vehicle_changed.v1',
  /** D-67: trip snapshot (logistics-service projection; driver push on assignment changes). */
  tripChanged: 'dispatch.trip_changed.v1',
  tripAssetsReconciled: 'dispatch.trip_assets_reconciled.v1',
  /** D-74 W6: GRNs posted for a receiving (accounting stock; analytics / finance consume later). */
  grnPosted: 'warehouse.grn_posted.v1',
  /** D-74 W1: an alert opened (notification-service fans HIGH / CRITICAL out to the warehouse). */
  alertRaised: 'warehouse.alert_raised.v1',
  /** D-74 W13: bins frozen for a cycle count. */
  binsFrozen: 'warehouse.bins_frozen.v1',
  /** D-74: a personal notice for one staff user (notification-service USER audience). */
  userNotice: 'warehouse.user_notice.v1',
  /** D-77 W15: an exception passed its SLA (auto) or was escalated by staff. */
  exceptionEscalated: 'warehouse.exception_escalated.v1',
  /** D-77 W14: a charge the vendor bears (vendor-risk write-off) → vendor-service deduction (P8). */
  vendorChargeRaised: 'warehouse.vendor_charge_raised.v1',
  /** D-77 W19.03: title of vendor-owned units passed (TRANSFER) or was lost in FarmX custody (LOSS) → vendor-service payable (P8). */
  titleTransferred: 'warehouse.title_transferred.v1',
  /** D-77 W19.03: a title transfer was reversed (cancel, RTO, customer return) → vendor-service deduction / payable reversal. */
  titleReversed: 'warehouse.title_reversed.v1',
  /** D-77 W19.06: SOR stock reaches its return window within 30 days (or now: return to vendor drafted). */
  sorReturnDue: 'warehouse.sor_return_due.v1',
  /** D-77 W10: a cold-room excursion reached a level (0 alert · 1 warning · 2 critical · 3 stock hold). */
  coldExcursionEscalated: 'warehouse.cold_excursion_escalated.v1',
  /** D-77 W17: return snapshot (pickup, receiving, grading, close) → order-service return. */
  returnUpdated: 'warehouse.return_updated.v1',
  /** D-79: snapshot of the variants a vendor supplies (vendor master) → product-service supply projection. */
  vendorSupplyChanged: 'warehouse.vendor_supply_changed.v1',
  /** D-79 P6 #214–215: the gate checked a vendor dispatch's papers, or asked the vendor for one. */
  vendorDocumentsChecked: 'warehouse.vendor_documents_checked.v1',
  /** D-79 P6: a vendor PO changed state (approved, rejected, sent back, cancelled, short-closed). */
  vendorPoChanged: 'warehouse.vendor_po_changed.v1',
  /** D-79 P7 #98–100: a damage incident on vendor-owned stock was raised, executed or cancelled. */
  vendorDamageChanged: 'warehouse.vendor_damage_changed.v1',
  /** D-75 W11.13: message the buyer about a shipment (template + ids; no tracking token). */
  notifyRequested: 'shipment.notify_requested.v1',
} as const;

export type WarehouseEventType = (typeof WAREHOUSE_EVENTS)[keyof typeof WAREHOUSE_EVENTS];

/** SETUP (draft) · ACTIVE · LIMITED (takes stock, no new allocations) · INACTIVE */
export type WarehouseStatusV1 = 'SETUP' | 'ACTIVE' | 'LIMITED' | 'INACTIVE';

/** Same values as product temperature classes: AMB · AMB_CTL · CC_REF · CC_FRZ · HAZ */
export type WarehouseTempClassV1 = 'AMB' | 'AMB_CTL' | 'CC_REF' | 'CC_FRZ' | 'HAZ';

/**
 * Full snapshot of one warehouse after any change (create, edit, status). `version` increases on
 * every change; a consumer keeps the highest one it has applied.
 */
export interface WarehouseUpsertedV1 {
  warehouseId: string;
  version: number;
  code: string;
  name: string;
  /** MOTHER (central) · DEPOT (C&F) */
  type: 'MOTHER' | 'DEPOT';
  status: WarehouseStatusV1;
  parentWarehouseId: string | null;
  addressLine: string;
  city: string;
  district: string | null;
  stateCode: string;
  pinCode: string;
  latitude: string | null;
  longitude: string | null;
  temperatureClasses: WarehouseTempClassV1[];
  /** The admin's switch; allocation also needs status ACTIVE. */
  isAllocatable: boolean;
  /** Lower = preferred when two warehouses cover a PIN at the same coverage priority. */
  priority: number;
  /**
   * D-80: also serves every PIN outside its coverage list (≤ 5,000 entries) at `allPinsPriority`
   * (higher = tried later): the central warehouse as the automatic backup. Absent on older events.
   */
  servesAllPins?: boolean;
  allPinsPriority?: number;
  /** D-80: GSTIN of the warehouse (phase 7: ship-from state per invoice). Absent on older events. */
  gstin?: string | null;
  /** Soft-deleted draft: consumers drop it. */
  deleted: boolean;
}

/**
 * The COMPLETE PIN coverage of one warehouse (replaces the previous set). Lower priority = tried
 * first. `coverageVersion` increases on every coverage change (separate from `version`).
 */
export interface WarehouseCoverageReplacedV1 {
  warehouseId: string;
  coverageVersion: number;
  /** At most 5,000 entries. */
  entries: { pinCode: string; priority: number }[];
}

/**
 * D-57a: the WMS owns physical stock. One event per WMS movement batch that changes what
 * inventory counts: sellable stock (available + reserved + picked + packed) and damaged stock.
 * inventory-service applies the deltas to its warehouse × SKU totals idempotently (inbox, keyed
 * by `movementId`). Status-only moves inside the sellable pool (e.g. allocate, pick) send nothing.
 */
export interface WarehouseStockChangedV1 {
  /** Idempotency key: one per WMS command. */
  movementId: string;
  warehouseId: string;
  /** What happened, for the inventory ledger: RECEIPT · QC_RELEASE · QC_HOLD · DAMAGE · QUARANTINE · EXPIRE · WRITE_OFF · ADJUSTMENT · TRANSFER_OUT · TRANSFER_IN · RETURN · RESTOCK · OPENING */
  kind: string;
  /** Human reference (CN-…, ADJ-…, TR-…). */
  refNo: string | null;
  lines: { variantId: string; sellableDelta: number; damagedDelta: number }[];
  actorUserId: string | null;
}

/** D-57a: thresholds are owned by the WMS; inventory keeps a read-only copy (one-way). */
export interface WarehouseThresholdsChangedV1 {
  warehouseId: string;
  variantId: string;
  safetyStock: number;
  reorderLevel: number;
  targetStock: number;
  /** Monotonic per warehouse × SKU; older versions are ignored. */
  version: number;
}

/**
 * D-57a: inventory → warehouse stock cutover progress (freeze start / deadline, activation,
 * rollback). notification-service tells the people who edit stock and thresholds.
 */
export interface WarehouseStockCutoverV1 {
  phase: 'FROZEN' | 'ACTIVE' | 'ROLLED_BACK';
  mode: 'INVENTORY' | 'FROZEN' | 'WMS';
  frozenAt: string | null;
  freezeDeadline: string | null;
  activatedAt: string | null;
  rolledBackAt: string | null;
  reason: string | null;
}

/** D-57: a background job failed after all retries (dead-lettered) or its heartbeat is stale. */
export interface WarehouseJobFailedV1 {
  job: string;
  kind: 'DEAD_LETTER' | 'STALE';
  error: string | null;
  attempts: number;
  lastSuccessAt: string | null;
}

/** F1 shipment states (one shipment per order × warehouse). */
export type ShipmentStatusV1 =
  | 'PENDING_RELEASE'
  | 'RELEASED'
  | 'ALLOCATED'
  | 'ASSIGNED'
  | 'PICKING'
  | 'PACKING'
  | 'QC'
  | 'READY_TO_DISPATCH'
  | 'DISPATCHED'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'FULFILLED'
  | 'DELIVERY_FAILED'
  | 'RETURNED_TO_WAREHOUSE'
  | 'CANCELLED';

/**
 * A shipment moved. Carries a snapshot of every shipment of the order, so order-service derives
 * the order status (IN_FULFILMENT / PARTIALLY_DELIVERED / DELIVERED) without its own copy.
 * No PII and never an OTP.
 */
export interface ShipmentStatusChangedV1 {
  shipmentId: string;
  shipmentNo: string;
  orderId: string;
  orderNo: string;
  warehouseId: string;
  from: ShipmentStatusV1 | null;
  to: ShipmentStatusV1;
  at: string;
  /** Every shipment of the order after this change (cancelled ones included). */
  orderShipments: {
    shipmentId: string;
    warehouseId: string;
    status: ShipmentStatusV1;
    /**
     * Shipment row version (goes up on every change). Consumers keep the highest version per
     * shipment, because two shipments changing at once can each publish a snapshot without the
     * other's change. Additive: absent on events published before 2026-11-24.
     */
    version?: number;
    /** Delivered quantities per order line (delivered / fulfilled shipments). */
    deliveredLines: { lineNo: number; variantId: string; qty: number }[];
  }[];
}

/**
 * Gate-out of one shipment. inventory issues the reservation line (orderRef = orderId,
 * warehouseId, variantId) exactly once per `dispatchId`; no reservation id is needed (§2a.11).
 */
export interface ShipmentDispatchedV1 {
  dispatchId: string;
  shipmentId: string;
  orderId: string;
  warehouseId: string;
  lines: { variantId: string; qty: number }[];
}

/** An order was split across warehouses or partly backordered (customer notice). */
export interface ShipmentSplitPlannedV1 {
  orderId: string;
  orderNo: string;
  legs: { warehouseId: string; qty: number; plannedAt: string | null }[];
  backorders: { variantId: string; qty: number; promiseDate: string | null }[];
}

/** Full routing snapshot; a consumer keeps the highest version (see @farmx/infra/routing). */
export interface RoutingRulesReplacedV1 {
  version: number;
  rules: RoutingRuleV1[];
  fallback: RoutingFallbackV1;
  /** `capReached` = the daily order cap is used up (republished by the cap watch). */
  throttles: {
    warehouseId: string;
    paused: boolean;
    maxOrdersPerDay: number | null;
    capReached?: boolean;
  }[];
}

/** Variant facts carried on quality events (so the consumer needs no product lookup). */
export interface QualityVariantFactsV1 {
  variantId: string;
  productId: string;
  sku: string;
  productName: string;
  variantName: string;
  brandName: string | null;
  packLabel: string;
  imageUrl: string | null;
  temperatureClass: string;
}

/** D-60: a goods receipt (CN) and its batch lines. */
export interface WarehouseReceiptCreatedV1 {
  receiptId: string;
  cnNo: string;
  warehouseId: string;
  warehouseName: string;
  /** VENDOR · TRANSFER · RETURN · OPENING */
  sourceType: string;
  vendorId: string | null;
  vendorName: string | null;
  receivedAt: string;
  receivedBy: string | null;
  lines: {
    lineNo: number;
    variant: QualityVariantFactsV1;
    batchId: string;
    batchNo: string;
    mfgDate: string | null;
    expiryDate: string | null;
    serialized: boolean;
    qty: number;
    /** QC_HOLD when the SKU has a quality policy, QUARANTINED for a blocked batch. */
    initialStatus: string;
  }[];
}

/** D-60: what left in one shipment, per batch (gate-out). No PII: user id only. */
export interface WarehouseShipmentBatchesV1 {
  shipmentId: string;
  shipmentNo: string;
  orderId: string;
  orderNo: string;
  customerUserId: string;
  warehouseId: string;
  dispatchedAt: string;
  lines: { variantId: string; batchId: string; qty: number }[];
}

/** D-60: the warehouses that will apply a quality decision (empty = nobody holds the batch). */
export interface WarehouseQualityTasksPlannedV1 {
  decisionId: string;
  batchId: string;
  warehouseIds: string[];
}

export type QualityTaskStatusV1 = 'PENDING' | 'DONE' | 'FAILED' | 'NO_STOCK' | 'SUPERSEDED';

/** D-60: one warehouse task of a quality decision changed state. */
export interface WarehouseQualityTaskUpdatedV1 {
  decisionId: string;
  batchId: string;
  warehouseId: string;
  status: QualityTaskStatusV1;
  qtyMoved: number;
  attempts: number;
  error: string | null;
}

/**
 * D-62: gate entry status change (inbound truck at the warehouse gate). Ids and codes only — no
 * driver PII. `debitNoteRequired` / `noReceipt` flag W6 follow-ups (debit note W6.12, receipt
 * missing).
 */
export interface GateEntryStatusChangedV1 {
  gateEntryId: string;
  entryNo: string;
  shipmentId: string;
  shipmentNo: string;
  warehouseId: string;
  vendorId: string | null;
  restockRequestId: string | null;
  vehicleRegNo: string;
  /** ARRIVED · WEIGHED_IN · APPROVED · UNLOADING · UNLOADED · WEIGHED_OUT · PASS_OUT · BLOCKED · HELD · REJECTED · EXITED · CANCELLED */
  status: string;
  previousStatus: string | null;
  /** COMPLETED · REJECTED (set at REJECTED / EXITED). */
  outcome: string | null;
  netKg: string | null;
  varianceKg: string | null;
  debitNoteRequired: boolean;
  noReceipt: boolean;
  at: string;
}

/** EMPLOYEE (FarmX staff) · PARTNER (own-vehicle contractor) · THREE_PL (works for a carrier). */
export type DispatchDriverTypeV1 = 'EMPLOYEE' | 'PARTNER' | 'THREE_PL';
export type DispatchFleetStatusV1 = 'ACTIVE' | 'INACTIVE' | 'MAINTENANCE';

/**
 * Full driver snapshot (keep the highest `version`). `warehouseId` null = shared pool (any
 * warehouse may assign). `userId` null = no app account (3PL token links only). No name / phone.
 */
export interface DispatchDriverChangedV1 {
  driverId: string;
  userId: string | null;
  warehouseId: string | null;
  carrierId: string | null;
  driverType: DispatchDriverTypeV1;
  defaultVehicleId: string | null;
  status: DispatchFleetStatusV1;
  version: number;
}

/** Full vehicle snapshot (keep the highest `version`). */
export interface DispatchVehicleChangedV1 {
  vehicleId: string;
  regNo: string;
  warehouseId: string | null;
  carrierId: string | null;
  vehicleClass: string;
  refrigerated: boolean;
  status: DispatchFleetStatusV1;
  version: number;
}

export type DispatchTripStatusV1 = 'PLANNED' | 'LOADING' | 'DEPARTED' | 'COMPLETED' | 'CANCELLED';
/** What a trip write changed. ASSIGNMENT = driver or vehicle (assignmentVersion went up). */
export type DispatchTripChangeV1 = 'CREATED' | 'ASSIGNMENT' | 'STATUS' | 'SHIPMENTS' | 'SCHEDULE';

/**
 * Full trip snapshot (keep the highest `version`). `assignmentVersion` goes up only when the
 * driver or vehicle changes; custody events carry it so a stale custody is never applied.
 */
export interface DispatchTripChangedV1 {
  tripId: string;
  tripNo: string;
  warehouseId: string;
  type: 'STANDARD' | 'BULK' | 'TRANSFER';
  status: DispatchTripStatusV1;
  driverId: string | null;
  vehicleId: string | null;
  assignmentVersion: number;
  changes: DispatchTripChangeV1[];
  shipmentIds: string[];
  plannedDepartAt: string | null;
  departedAt: string | null;
  completedAt: string | null;
  version: number;
}

/**
 * D-67: the warehouse confirmed which shippers / loggers of a trip came back. `lostAssetIds` were
 * not returned (logistics-service may deduct them from the driver's earnings, Phase 6).
 */
export interface DispatchTripAssetsReconciledV1 {
  tripId: string;
  warehouseId: string;
  driverId: string | null;
  returned: number;
  lostAssetIds: string[];
  confirmedAt: string;
}

/** D-74 W6: one GRN per CN of a receiving, posted in one transaction. */
export interface WarehouseGrnPostedV1 {
  receivingId: string;
  rcvNo: string;
  warehouseId: string;
  vendorId: string | null;
  grns: {
    grnNo: string;
    cnNo: string;
    receiptId: string;
    poNo: string | null;
    acceptedUnits: number;
  }[];
  postedAt: string;
}

/** D-74 W1: alert opened. Severity HIGH / CRITICAL is pushed to staff holding inventory.view there. */
export interface WarehouseAlertRaisedV1 {
  alertId: string;
  warehouseId: string;
  type: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  title: string;
  detail: string;
  deepLink: string | null;
  raisedAt: string;
}

/**
 * D-77 W14: a charge to a vendor. vendor-service turns it into one deduction per `sourceRef`
 * (unique). Money as integer paise text.
 */
export interface WarehouseVendorChargeRaisedV1 {
  /**
   * STORAGE (SOR kept past its return window + grace, per day). WRITE_OFF is not sent any more
   * (D-84): goods lost at the vendor's risk are never paid for, a charge would take them twice.
   */
  kind: 'WRITE_OFF' | 'STORAGE';
  /** Dedupe key: `<docNo>:<vendorId>` · `storage:<vendorId>:<warehouseId>:<YYYY-MM-DD>`. */
  sourceRef: string;
  sourceId: string;
  sourceNo: string;
  vendorId: string;
  warehouseId: string;
  variantId: string;
  qty: number;
  amountPaise: string;
  reasonCode: string;
  raisedAt: string;
}

/**
 * D-77 W19.03: ids only — vendor-service reads the event over `/internal/wms/title-events/:id`.
 * KEPT (D-84): units came back or got lost at the cost of FarmX or the carrier; the sale stands.
 */
export interface WarehouseTitleEventV1 {
  titleEventId: string;
  kind: 'TRANSFER' | 'REVERSAL' | 'LOSS' | 'KEPT';
  vendorId: string;
}

/** D-77 W19.06: one per vendor × warehouse and step (DUE = within 30 days, RTV = return drafted). */
export interface WarehouseSorReturnDueV1 {
  vendorId: string;
  warehouseId: string;
  step: 'DUE' | 'RTV';
  batches: number;
  units: number;
  firstDueOn: string;
  rtvIds: string[];
}

/** D-77 W15: exception escalated → staff holding `permission` at the warehouse (ids + staff text). */
export interface WarehouseExceptionEscalatedV1 {
  exceptionId: string;
  exNo: string;
  warehouseId: string;
  type: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  level: number;
  permission: string;
  title: string;
  /** true = SLA breach (job), false = escalated by a person. */
  auto: boolean;
  escalatedAt: string;
}

/** D-77 W10: cold-room excursion level reached (push to the warehouse's cold-chain staff). */
export interface WarehouseColdExcursionEscalatedV1 {
  excursionId: string;
  excNo: string;
  warehouseId: string;
  zoneId: string | null;
  deviceId: string;
  /** HIGH | LOW | SPIKE | MANUAL */
  kind: string;
  level: number;
  /** °C as text (Decimal). */
  peakC: string;
  title: string;
  escalatedAt: string;
}

/** D-74 W13: bins frozen by a count (ids + codes only). */
export interface WarehouseBinsFrozenV1 {
  countId: string;
  countNo: string;
  warehouseId: string;
  binCodes: string[];
  frozenBy: string;
  frozenAt: string;
}

/** D-74: personal notice → notification-service USER audience (reaches the handheld via SSE). */
export interface WarehouseUserNoticeV1 {
  userId: string;
  warehouseId: string;
  /** D-75 adds SHORT_PICK (resolved), WAVE (released / zone), RESTOCK, MAINTENANCE_DUE. */
  kind:
    | 'OVERRIDE_DECIDED'
    | 'COUNT_ASSIGNED'
    | 'TASK_ASSIGNED'
    | 'SHORT_PICK'
    | 'WAVE'
    | 'RESTOCK'
    | 'MAINTENANCE_DUE';
  refNo: string;
  title: string;
  body: string;
  deepLink: string | null;
}

/**
 * D-75 W11.13: message the buyer about a shipment (staff "Notify" or a confirmed re-delivery slot).
 * Ids, numbers and the template only: the tracking link is fetched at SMS send time, never carried.
 */
/**
 * Stored / shown in place of a tracking URL (the token is a bearer secret). notification-service
 * renders it into the SMS text it stores and swaps in the real link only in memory at send time.
 */
export const TRACKING_URL_MASK = '…/track/••••';

export interface ShipmentNotifyRequestedV1 {
  shipmentId: string;
  shipmentNo: string;
  orderId: string;
  orderNo: string;
  template: 'shipment.dispatched' | 'shipment.slot_confirmed';
  channel: 'SMS' | 'PUSH';
  /** slot_confirmed: the new delivery window as an IST label, e.g. "10 Dec, 10:00-13:00". */
  slotLabel: string | null;
  requestedAt: string;
}

/**
 * D-77 W17: the warehouse side of a return after every change. `version` grows by one per change:
 * order-service applies a snapshot only when it is newer than the last one it stored. An RTO
 * (`orderReturnId` null) is first seen here; order-service then creates its return record.
 */
export interface WarehouseReturnUpdatedV1 {
  returnId: string;
  returnNo: string;
  orderReturnId: string | null;
  type: 'CUSTOMER_RETURN' | 'RTO';
  status:
    | 'EXPECTED'
    | 'PICKUP_SCHEDULED'
    | 'PICKED_UP'
    | 'RECEIVED'
    | 'INSPECTED'
    | 'CLOSED'
    | 'CANCELLED';
  version: number;
  orderId: string;
  shipmentId: string;
  warehouseId: string;
  /**
   * receivedQty = units received; acceptedQty = received units graded eligible for credit. RTO: qty =
   * units sent out; fewer received = the rest is lost (the buyer is credited for all of them, D-84).
   */
  lines: {
    orderLineNo: number;
    variantId: string;
    qty: number;
    receivedQty: number;
    acceptedQty: number;
  }[];
  /** D-80 P8, RTO: the warehouse checked that the buyer caused the failed delivery (delivery charge). */
  buyerFault?: boolean;
  updatedAt: string;
}

/** D-79: every variant the vendor currently supplies (full list; newest version wins). */
export interface WarehouseVendorSupplyChangedV1 {
  vendorId: string;
  version: number;
  variantIds: string[];
}

/**
 * D-79 P6: gate result for the papers of one vendor ASN (vendorAsnRef = vendor-service dispatchNo).
 * docType is the vendor type (PROFORMA · CHALLAN · EWAY_BILL · GOODS_ON_APPROVAL). notify = the
 * gate asked the vendor for the papers in `missing` (#215).
 */
export interface WarehouseVendorDocumentsCheckedV1 {
  vendorId: string;
  asnId: string;
  vendorAsnRef: string;
  results: { docType: string; status: 'ACCEPTED' | 'REJECTED'; note: string | null }[];
  missing: string[];
  note: string | null;
  notify: boolean;
  at: string;
}

/** D-79 P6: a PROCUREMENT request of a vendor changed state (the warehouse PO). */
export interface WarehouseVendorPoChangedV1 {
  poId: string;
  requestNo: string;
  poNo: string | null;
  vendorId: string;
  status: string;
  /** APPROVED · REJECTED · SENT_BACK · CANCELLED · CLOSED */
  change: string;
  note: string | null;
  at: string;
}

export interface WarehouseVendorDamageChangedV1 {
  incidentId: string;
  incidentNo: string;
  vendorId: string;
  warehouseId: string;
  /** AWAITING_ELECTION · RETURN_CHOSEN · DESTROY_CHOSEN · CLOSED · CANCELLED */
  status: string;
  /** RAISED · EXECUTED · CANCELLED */
  change: string;
  units: number;
  note: string | null;
  at: string;
}

export interface WarehouseEventMap {
  'warehouse.vendor_supply_changed.v1': WarehouseVendorSupplyChangedV1;
  'warehouse.vendor_documents_checked.v1': WarehouseVendorDocumentsCheckedV1;
  'warehouse.vendor_po_changed.v1': WarehouseVendorPoChangedV1;
  'warehouse.vendor_damage_changed.v1': WarehouseVendorDamageChangedV1;
  'warehouse.grn_posted.v1': WarehouseGrnPostedV1;
  'warehouse.alert_raised.v1': WarehouseAlertRaisedV1;
  'warehouse.bins_frozen.v1': WarehouseBinsFrozenV1;
  'warehouse.user_notice.v1': WarehouseUserNoticeV1;
  'warehouse.exception_escalated.v1': WarehouseExceptionEscalatedV1;
  'warehouse.vendor_charge_raised.v1': WarehouseVendorChargeRaisedV1;
  'warehouse.title_transferred.v1': WarehouseTitleEventV1;
  'warehouse.title_reversed.v1': WarehouseTitleEventV1;
  'warehouse.sor_return_due.v1': WarehouseSorReturnDueV1;
  'warehouse.cold_excursion_escalated.v1': WarehouseColdExcursionEscalatedV1;
  'warehouse.return_updated.v1': WarehouseReturnUpdatedV1;
  'dispatch.driver_changed.v1': DispatchDriverChangedV1;
  'dispatch.vehicle_changed.v1': DispatchVehicleChangedV1;
  'dispatch.trip_changed.v1': DispatchTripChangedV1;
  'dispatch.trip_assets_reconciled.v1': DispatchTripAssetsReconciledV1;
  'gate_entry.status_changed.v1': GateEntryStatusChangedV1;
  'warehouse.receipt_created.v1': WarehouseReceiptCreatedV1;
  'warehouse.shipment_batches.v1': WarehouseShipmentBatchesV1;
  'warehouse.quality_tasks_planned.v1': WarehouseQualityTasksPlannedV1;
  'warehouse.quality_task_updated.v1': WarehouseQualityTaskUpdatedV1;
  'warehouse.routing_rules_replaced.v1': RoutingRulesReplacedV1;
  'shipment.status_changed.v1': ShipmentStatusChangedV1;
  'shipment.dispatched.v1': ShipmentDispatchedV1;
  'shipment.split_planned.v1': ShipmentSplitPlannedV1;
  'shipment.notify_requested.v1': ShipmentNotifyRequestedV1;
  'warehouse.job_failed.v1': WarehouseJobFailedV1;
  'warehouse.stock_cutover.v1': WarehouseStockCutoverV1;
  'warehouse.stock_changed.v1': WarehouseStockChangedV1;
  'warehouse.thresholds_changed.v1': WarehouseThresholdsChangedV1;
  'warehouse.upserted.v1': WarehouseUpsertedV1;
  'warehouse.coverage_replaced.v1': WarehouseCoverageReplacedV1;
}

export type WarehouseEvent<T extends WarehouseEventType = WarehouseEventType> = EventEnvelope<
  T,
  WarehouseEventMap[T]
>;
