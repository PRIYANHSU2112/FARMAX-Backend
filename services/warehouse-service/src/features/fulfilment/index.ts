// Public API of the fulfilment feature. Other features import ONLY from here.
export {
  customerShipmentsModule,
  driverLinkModule,
  fulfilmentAdminModule,
  fulfilmentInternalModule,
  fulfilmentMetricsModule,
  fulfilmentModule,
  trackModule,
} from './fulfilment.module.js';
export type { FulfilmentHandover } from './fulfilment.handover.js';
export { parsePackageCode } from './fulfilment.handover.js';
export { TRACK_TAG } from './fulfilment.handover.docs.js';
export { METRICS_TAG } from './fulfilment.metrics.docs.js';
export { CUSTOMER_TAG, DELIVERY_AREA, DRIVER_TAG } from './fulfilment.delivery.docs.js';
export { EXCEPTIONS_AREA, FLOOR_AREA, FULFILMENT_AREA } from './fulfilment.docs.js';
export type { FulfilmentOrders } from './fulfilment.orders.js';
export type { DriverStop, FulfilmentQueries } from './fulfilment.queries.js';
export type { AppHandover } from './fulfilment.delivery.js';
export type { FulfilmentSync } from './fulfilment.sync.js';
export {
  SHIPMENT_STATUSES,
  addDays,
  boxRange,
  invoiceLinesHash,
  istAt,
  istDay,
  istStart,
  slaDueAt,
} from './fulfilment.rules.js';
export type { FulfilmentFloor, GateInvoice } from './fulfilment.floor.js';
export { AMEND_AREA, SPLIT_AREA } from './fulfilment.split.docs.js';
