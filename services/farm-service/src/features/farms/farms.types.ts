import type { CursorQuery } from '@farmx/common/types';

export type FarmCategory = 'POULTRY_FARM' | 'HATCHERY' | 'FEED_MILL' | 'BACKYARD';
export type ProductionType =
  'LAYER' | 'BROILER' | 'BROILER_BREEDER' | 'LAYER_BREEDER' | 'HATCHERY' | 'FEED_MILL' | 'BACKYARD';
export type FarmStatus =
  | 'DRAFT'
  | 'UNDER_REVIEW'
  | 'NEEDS_ATTENTION'
  | 'ACTIVE'
  | 'SUSPENDED'
  | 'REJECTED'
  | 'MERGED'
  | 'CLOSED';
export type KycStatus = 'NOT_STARTED' | 'PENDING' | 'VERIFIED' | 'REJECTED';
export type CapacityMetric = 'BIRDS' | 'EGGS' | 'FEED_TONNES';
export type CapacityPeriod =
  'STANDING' | 'PER_CYCLE' | 'PER_SETTING' | 'PER_WEEK' | 'PER_HOUR' | 'PER_DAY' | 'PER_MONTH';
export type AgeBand = 'AGE_18_30' | 'AGE_31_45' | 'AGE_46_60' | 'AGE_60_PLUS';
export type InvoiceNameSource = 'FARM_NAME' | 'GST_TRADE_NAME';
export type InvoiceNameReviewStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

/** "Keep farm name & send for review" state (null = never asked). */
export interface InvoiceNameReviewView {
  status: InvoiceNameReviewStatus;
  requestedAt: string | null;
  reviewedAt: string | null;
  /** Staff reason (shown on rejection). */
  note: string | null;
}
export type ActorType = 'OWNER' | 'ADMIN' | 'SYSTEM';

export interface CapacityInput {
  productionType: ProductionType;
  metric: CapacityMetric;
  value: number;
  period: CapacityPeriod;
}

export interface CapacityView extends CapacityInput {
  rank: number;
}

export interface OwnerView {
  id: string;
  userId: string;
  fullName: string;
  phone: string | null;
  ageBand: AgeBand | null;
  panMasked: string | null;
  aadhaarLast4: string | null;
  kycStatus: KycStatus;
  personalizedOffers: boolean;
  /** PAN card accepted by a reviewer: the PAN is locked (Documents screen lock icon). */
  panVerified: boolean;
  /** Aadhaar e-KYC OTP passed ("Owner Aadhaar · Verified"). */
  aadhaarVerified: boolean;
}

export interface LocationView {
  latitude: number | null;
  longitude: number | null;
  gpsAccuracyM: number | null;
  capturedAt: string | null;
  addressLine: string | null;
  village: string | null;
  pinCode: string | null;
  territoryCode: string | null;
  districtName: string | null;
  mandalName: string | null;
  primaryNodeId: string | null;
  backupNodeId: string | null;
  /** "served from Mother WH (Eluru)": node names + delivery promise from the pin directory. */
  primaryNodeName: string | null;
  backupNodeName: string | null;
  /** e.g. "Next-day delivery here"; null when the pin has none. */
  deliveryPromise: string | null;
}

/** Full farm view (customer detail, admin detail, internal reads). PII masked. */
export interface FarmView {
  id: string;
  farmCode: string | null;
  farmCodePreview: string | null;
  category: FarmCategory;
  productionTypes: ProductionType[];
  name: string;
  status: FarmStatus;
  statusReason: string | null;
  registrationStep: number;
  owner: OwnerView;
  capacities: CapacityView[];
  totalBirdCapacity: number | null;
  location: LocationView | null;
  billing: {
    gstin: string | null;
    invoiceNameSource: InvoiceNameSource;
    invoiceName: string | null;
    /** gstin is set only from an ACTIVE portal verification, so present = verified. */
    gstVerified: boolean;
    /** GST portal "Legal Name of Business". */
    businessName: string | null;
    tradeName: string | null;
    gstVerifiedAt: string | null;
    /** PENDING / REJECTED: invoices use the GST trade name; APPROVED: the farm name. */
    invoiceNameReview: InvoiceNameReviewView | null;
  };
  kycDeferred: boolean;
  channel: string;
  createdByUserId: string;
  mergedIntoFarmId: string | null;
  submittedAt: string | null;
  activatedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface FarmSummary {
  id: string;
  farmCode: string | null;
  name: string;
  category: FarmCategory;
  productionTypes: ProductionType[];
  status: FarmStatus;
  registrationStep: number;
  village: string | null;
  pinCode: string | null;
  totalBirdCapacity: number | null;
  createdAt: string;
}

export interface AdminFarmListItem extends FarmSummary {
  ownerId: string;
  ownerName: string;
  ownerPhone: string | null;
  territoryCode: string | null;
  kycStatus: KycStatus;
  submittedAt: string | null;
  invoiceNameReview: InvoiceNameReviewStatus | null;
}

export interface FarmPassView {
  farmCode: string;
  name: string;
  ownerName: string;
  locationLabel: string;
  productionSummary: string;
  totalBirdCapacity: number | null;
  memberSince: string;
  qr: { payload: string; signature: string };
  shareText: string;
}

/** Candidate found by the dedupe query (one per matching farm). */
export interface DuplicateCandidate {
  farmId: string;
  ownerId: string;
  farmCode: string | null;
  name: string;
  sameOwner: boolean;
  distanceM: number | null;
  nameSimilarity: number;
  panMatch: boolean;
  gstinMatch: boolean;
}

// ── Inputs ──

export interface DetailsInput {
  name: string;
  ownerName: string;
  productionTypes?: ProductionType[];
  capacities: CapacityInput[];
}

export interface LocationInput {
  latitude: number;
  longitude: number;
  accuracyM: number;
  capturedAt: string;
  village: string;
  pinCode: string;
  /** District typed by the user; used only for a pin outside the delivery directory. */
  district?: string;
  addressLine?: string;
}

export interface QuickSignupInput {
  ownerName: string;
  addressLine: string;
  village: string;
  pinCode: string;
  /** District typed by the user; used only for a pin outside the delivery directory. */
  district?: string;
  latitude?: number;
  longitude?: number;
  accuracyM?: number;
  birds?: number;
  personalizedOffers?: boolean;
}

export interface OwnerPrefsInput {
  ageBand?: AgeBand | null;
  personalizedOffers?: boolean;
}

export interface UpdateActiveFarmInput {
  addressLine?: string;
  /** Ranked; [0] (the primary type in the Farm ID) cannot change. Needs `capacities`. */
  productionTypes?: ProductionType[];
  capacities?: CapacityInput[];
}

export interface AdminUpdateInput {
  name?: string;
  ownerName?: string;
  addressLine?: string;
  capacities?: CapacityInput[];
  reason: string;
}

export interface FarmListQuery extends CursorQuery {
  status?: FarmStatus;
}

export interface AdminFarmListQuery extends CursorQuery {
  q?: string;
  status?: FarmStatus;
  category?: FarmCategory;
  productionType?: ProductionType;
  territoryCode?: string;
  pinCode?: string;
  kycStatus?: KycStatus;
  channel?: string;
  createdFrom?: string;
  createdTo?: string;
  /** `PENDING` = the "invoice as farm name" review queue. */
  invoiceNameReview?: InvoiceNameReviewStatus;
}

export type AdminAction = 'suspend' | 'reactivate' | 'close' | 'reject' | 'request-changes';

/** Owner + farm context handed to the kyc and review features. */
export interface FarmContext {
  farm: FarmView;
  ownerId: string;
  ownerUserId: string;
}

/** What the content feed needs about a reader's farm (never serialized to clients). */
export interface ReaderContext {
  territoryCode: string | null;
  /** Sorted (stable cache keys). */
  productionTypes: string[];
  lat: number | null;
  lng: number | null;
}

/** Push audience segment of a content item (empty list = no restriction). */
export interface OwnerSegment {
  territoryCodes: string[];
  productionTypes: string[];
}

/** GET /admin/farms/lookup */
export interface FarmNameView {
  id: string;
  farmCode: string | null;
  name: string | null;
  ownerId: string;
  ownerName: string;
}

/** ads-service (D-73) audience: places are a union (territory, mandal or pin); the rest narrow it. */
export interface AudienceQuery {
  territoryCodes: string[];
  /** `<territoryCode>:<mandalName>` */
  mandalKeys: string[];
  pinCodes: string[];
  ageBands: AgeBand[];
  productionTypes: ProductionType[];
  /** BACKYARD farms (B2C buyers) too. */
  includeB2c: boolean;
}

/** ads-service serving (D-73): what an ad may target for one customer, per live farm. */
export interface FarmTargeting {
  ageBand: AgeBand | null;
  /** Owner consent to personalised offers: false = no ads are served. */
  personalizedOffers: boolean;
  farms: {
    farmId: string;
    /** `<territoryCode>:<mandalName>`, null when the farm has no mandal yet. */
    mandalKey: string | null;
    pinCode: string | null;
    productionTypes: ProductionType[];
    /** BACKYARD farm (B2C buyer). */
    b2c: boolean;
    primaryNodeId: string | null;
    backupNodeId: string | null;
  }[];
}

export interface AudienceCount {
  /** Live farms whose owner allows personalised offers. */
  reachable: number;
  /** Live farms that match but whose owner said no to personalised offers. */
  optedOut: number;
  byMandal: { mandalKey: string; farms: number }[];
}
