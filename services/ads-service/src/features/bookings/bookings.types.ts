import type { AdBookingStatus, AdDestination, AdObjective } from './bookings.repository.js';

import type { PlacementCode, PricedCode } from '../placements/index.js';

export const OBJECTIVES = [
  'BRAND_AWARENESS',
  'PRODUCT_PROMOTION',
  'CLEARANCE_PUSH',
  'SALES_CALL',
] as const satisfies readonly AdObjective[];

export const DESTINATIONS = [
  'PRODUCT_PAGE',
  'BRAND_STORE',
  'CATEGORY_PAGE',
  'CLEARANCE_OFFER',
  'SALES_CALL',
] as const satisfies readonly AdDestination[];

/** Where a tap can go, per objective (guide step 1); the first is the default. */
export const DESTINATIONS_BY_OBJECTIVE: Record<AdObjective, readonly AdDestination[]> = {
  PRODUCT_PROMOTION: ['PRODUCT_PAGE', 'BRAND_STORE'],
  BRAND_AWARENESS: ['BRAND_STORE', 'CATEGORY_PAGE'],
  CLEARANCE_PUSH: ['CLEARANCE_OFFER'],
  SALES_CALL: ['SALES_CALL'],
};

/** Statuses where the booking still owns seats (closing an advertiser needs none of these). */
export const OPEN_STATUSES = [
  'HELD',
  'PENDING_AUTHORIZATION',
  'PENDING_VALIDATION',
  'PENDING_CLINICAL',
  'RETURNED',
  'SCHEDULED',
  'LIVE',
  'PAUSED',
] as const satisfies readonly AdBookingStatus[];

/** In review or running: the creative is frozen (the vendor makes a new one to change it). */
export const CREATIVE_FROZEN = [
  'PENDING_AUTHORIZATION',
  'PENDING_VALIDATION',
  'PENDING_CLINICAL',
  'SCHEDULED',
  'LIVE',
  'PAUSED',
] as const satisfies readonly AdBookingStatus[];

/** The three review gates and the status each waits in. */
export const GATE_STATUS = {
  AUTHORIZATION: 'PENDING_AUTHORIZATION',
  VALIDATION: 'PENDING_VALIDATION',
  CLINICAL: 'PENDING_CLINICAL',
} as const satisfies Record<string, AdBookingStatus>;
export type Gate = keyof typeof GATE_STATUS;

export interface ReviewQueueQuery {
  status: (typeof GATE_STATUS)[Gate];
  /** Leave out bookings this user decided at an earlier gate. */
  hideActor?: string;
  cursor?: string;
  limit: number;
}

export const BOOKING_STATUSES = [
  'DRAFT',
  ...OPEN_STATUSES,
  'COMPLETED',
  'CANCELLED',
  'REJECTED',
  'RELEASED',
] as const satisfies readonly AdBookingStatus[];

export const AGE_BANDS = ['AGE_18_30', 'AGE_31_45', 'AGE_46_60', 'AGE_60_PLUS'] as const;
export const PRODUCTION_TYPES = [
  'LAYER',
  'BROILER',
  'BROILER_BREEDER',
  'LAYER_BREEDER',
  'HATCHERY',
  'FEED_MILL',
  'BACKYARD',
] as const;

/** Audience filters (places are a union; age and production type narrow it). */
export interface AudienceInput {
  territoryCodes: string[];
  mandalKeys: string[];
  pinCodes: string[];
  ageBands: string[];
  productionTypes: string[];
  includeB2c: boolean;
}

export interface CreateBookingInput {
  campaignId?: string;
  campaignName?: string;
  objective: AdObjective;
  productId?: string;
  variantId?: string;
  brandId?: string;
  categoryId?: string;
}

export interface UpdateBookingInput {
  expectedVersion: number;
  productId?: string;
  variantId?: string;
  brandId?: string;
  categoryId?: string | null;
  audience?: AudienceInput;
  placementCode?: PricedCode;
  days?: string[];
  destination?: AdDestination;
  creativeId?: string | null;
}

export type PayMethod = 'WALLET' | 'RAZORPAY';

export interface BookingListQuery {
  status?: AdBookingStatus;
  campaignId?: string;
  advertiserId?: string;
  placementCode?: PlacementCode;
  cursor?: string;
  limit: number;
}

export interface MoneyView {
  subtotal: string;
  launchDiscount: string;
  bonusUsed: string;
  taxable: string;
  cgst: string;
  sgst: string;
  igst: string;
  total: string;
  totalPaise: number;
  refunded: string;
  bonusRefunded: string;
}

export interface DayView {
  day: string;
  fare: string;
  discount: string;
  status: 'HELD' | 'SOLD';
  fillTag: string;
  season: string;
  leadMultiplier: number;
  lastMinute: boolean;
  /** Minutes stopped that day (day-close), null before. */
  downMinutes: number | null;
  credited: boolean;
  recognised: string;
}

export interface BookingView {
  id: string;
  bookingNo: string;
  advertiserId: string;
  campaignId: string;
  objective: AdObjective;
  productId: string | null;
  variantId: string | null;
  categoryId: string | null;
  brandId: string | null;
  audience: AudienceInput & {
    /** Reachable farms when last counted (opted in to offers). */
    farms: number | null;
    /** Mandals the seats are taken in (those with reachable farms). */
    seatMandals: string[];
  };
  placementCode: PlacementCode | null;
  days: string[];
  startDate: string | null;
  endDate: string | null;
  creativeId: string | null;
  creativeVersion: number | null;
  needsClinical: boolean;
  destination: AdDestination | null;
  status: AdBookingStatus;
  statusReason: string | null;
  holdExpiresAt: string | null;
  review: {
    gateEnteredAt: string | null;
    slaDueAt: string | null;
    slaBreachedAt: string | null;
    authorizedBy: string | null;
    authorizedAt: string | null;
    validatedBy: string | null;
    validatedAt: string | null;
    clinicalBy: string | null;
    clinicalAt: string | null;
    returnCodes: string[];
    returnCount: number;
  };
  /** Serving (rule 21): why it is stopped and its run milestones. */
  serving: {
    pauseCauses: string[];
    pausedFrom: string | null;
    conditions: Record<string, unknown>;
    liveAt: string | null;
    completedAt: string | null;
    cancelledAt: string | null;
    dateChangeUsed: boolean;
    resultsFinalAt: string | null;
    makeGoodOf: string | null;
  };
  money: MoneyView;
  paidVia: 'WALLET' | 'RAZORPAY' | null;
  paidAt: string | null;
  invoiceId: string | null;
  editVersion: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** What a Razorpay payment pays for (kept on ad_payments.quote; a late capture re-applies it). */
export interface PaymentQuote {
  placementCode: PricedCode;
  scopeKey: string;
  seatMandals: string[];
  rateCardId: string | null;
  days: { day: string; farePaise: string; discountPaise: string; breakdown: unknown }[];
  money: Record<
    | 'subtotalPaise'
    | 'launchDiscountPaise'
    | 'bonusUsedPaise'
    | 'taxablePaise'
    | 'cgstPaise'
    | 'sgstPaise'
    | 'igstPaise'
    | 'totalPaise',
    string
  >;
}
