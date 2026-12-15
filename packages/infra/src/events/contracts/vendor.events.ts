/**
 * Event contracts PUBLISHED by vendor-service (D-77 settlement, D-79 vendor platform). Ids and
 * amounts only, never bank data or full KYC numbers. Money is integer PAISE as a string.
 */
export const VENDOR_EVENT_SOURCE = 'vendor-service';

export const VENDOR_EVENTS = {
  exposureAlert: 'settlement.exposure_alert.v1',
  profileUpdated: 'vendor.profile_updated.v1',
  notice: 'vendor.notice.v1',
} as const;

export type VendorEventType = (typeof VENDOR_EVENTS)[keyof typeof VENDOR_EVENTS];

/** Unpaid vendor money (accrued + in runs) went above the alert ceiling; once per IST day. */
export interface SettlementExposureAlertV1 {
  day: string;
  exposurePaise: string;
  ceilingPaise: string;
  vendors: number;
}

/** One verified licence as copied to the other services (number shown to staff only). */
export interface VendorLicenceSnapshot {
  type: string;
  number: string;
  expiresOn: string;
  categoryIds: string[];
}

/**
 * D-79: FULL snapshot of a vendor's identity after any change (newest `version` wins; consumers
 * rebuild their copy from it, so order and redelivery are safe). Consumers: warehouse-service
 * (vendor master), ads-service (advertiser), product-service (licence coverage → listings).
 */
export interface VendorProfileUpdatedV1 {
  vendorId: string;
  version: number;
  code: string | null;
  tradeName: string;
  legalName: string | null;
  gstin: string | null;
  stateCode: string | null;
  phone: string | null;
  email: string | null;
  /** ACTIVE · SUSPENDED · INACTIVE */
  status: string;
  /** LEGACY_UNVERIFIED · VERIFIED */
  kycStatus: string;
  kycVerifiedAt: string | null;
  /** VERIFIED licences only. */
  licences: VendorLicenceSnapshot[];
  /** { categoryId: 'YYYY-MM-DD' | null } for every category that needs a licence; null = uncovered. */
  coverage: Record<string, string | null>;
  /** Earliest expiry among verified licences (display only); null = none on file. */
  licenceValidUntil: string | null;
}

/**
 * D-79: a vendor notification (one generic event; notification-service picks the template by
 * `kind` and sends it to the vendor's users holding `permission`). `ref` names the record.
 */
export interface VendorNoticeV1 {
  vendorId: string;
  kind: string;
  /** Vendor permission the recipients must hold (vendor_portal.view, vendor_finance.view, …). */
  permission: string;
  ref: string | null;
  /** Small template variables (strings / numbers only, no KYC numbers). */
  vars: Record<string, string | number | null>;
  /** Dedupe key (one notice per key). */
  key: string;
  /**
   * D-79 P9: only these users of the vendor (≤ 100: the assigned rep, digest subscribers). The
   * producer has already checked they belong to `vendorId`. Absent = everyone holding `permission`.
   */
  userIds?: string[];
}

export interface VendorEventMap {
  'settlement.exposure_alert.v1': SettlementExposureAlertV1;
  'vendor.profile_updated.v1': VendorProfileUpdatedV1;
  'vendor.notice.v1': VendorNoticeV1;
}
