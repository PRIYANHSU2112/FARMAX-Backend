/**
 * Event contracts PUBLISHED by vendor-service (D-77 settlement). Ids and amounts only, never bank
 * data. Money is integer PAISE as a string. Consumer: notification-service (finance alert).
 */
export const VENDOR_EVENT_SOURCE = 'vendor-service';

export const VENDOR_EVENTS = {
  exposureAlert: 'settlement.exposure_alert.v1',
} as const;

export type VendorEventType = (typeof VENDOR_EVENTS)[keyof typeof VENDOR_EVENTS];

/** Unpaid vendor money (accrued + in runs) went above the alert ceiling; once per IST day. */
export interface SettlementExposureAlertV1 {
  day: string;
  exposurePaise: string;
  ceilingPaise: string;
  vendors: number;
}

export interface VendorEventMap {
  'settlement.exposure_alert.v1': SettlementExposureAlertV1;
}
