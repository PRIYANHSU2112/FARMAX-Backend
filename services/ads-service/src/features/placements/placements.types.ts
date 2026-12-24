/** The seven ad placements (fixed codes, seeded by the migration). */
export const PLACEMENT_CODES = [
  'P1_HOME_HERO',
  'P2_CATEGORY_BANNER',
  'P3_SPONSORED_PRODUCT',
  'P4_FEED_CARD',
  'P5_INTERSTITIAL',
  'P6_CLEARANCE',
  'P7_MESSAGING',
] as const;
export type PlacementCode = (typeof PLACEMENT_CODES)[number];

/** Placements the rate card prices (P7 WhatsApp / push is a later release, R1.1). */
export const PRICED_CODES = PLACEMENT_CODES.filter((code) => code !== 'P7_MESSAGING');
export type PricedCode = Exclude<PlacementCode, 'P7_MESSAGING'>;

export type PlacementStatus = 'ACTIVE' | 'PAUSED' | 'LATER';
export type RateCardStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN';

export const FILL_TAGS = ['SAVER', 'STANDARD', 'FLEX', 'LAST_SLOTS'] as const;
export type FillTag = (typeof FILL_TAGS)[number];
export const SEASONS = ['LEAN', 'NORMAL', 'PEAK'] as const;
export type Season = (typeof SEASONS)[number];

/** The versioned rate card (`ad_rate_cards.config`), validated by `rateCardConfigSchema`. */
export interface RateCardConfig {
  /** Per slot-day for 100 farms, before GST; capacity per mandal (P2, P3: per category) per day. */
  placements: Record<PricedCode, { baseFareRupees: number; capacity: number }>;
  /** Seat tags by fill after taking the seat, ascending; the last one ends at 100 %. */
  fillBuckets: { tag: FillTag; upToPercent: number; multiplier: number }[];
  seasons: Record<Season, number>;
  /** Days outside every range are NORMAL. */
  seasonCalendar: { from: string; to: string; season: 'LEAN' | 'PEAK' }[];
  /** ≥ earlyDays → earlyMultiplier; < lateDays → lateMultiplier; otherwise 1. */
  leadTime: {
    earlyDays: number;
    earlyMultiplier: number;
    lateDays: number;
    lateMultiplier: number;
  };
  /** A free seat on a day that starts within `hours`. */
  lastMinute: { hours: number; multiplier: number };
  /** Band around the reach-adjusted base. */
  clamp: { min: number; max: number };
  blackoutDays: string[];
  /** Smallest audience that can be booked or reported (privacy floor 25). */
  minAudienceFarms: number;
  /** Impressions per farm per ad per day. */
  frequencyCap: number;
  holdMinutes: number;
  topUpBonus: { minRupees: number; percent: number };
  /** D-84: GST is charged when a vendor tops up (the CA decides); absent = no, at the booking. */
  gstOnTopUp?: boolean;
  launchPartnerPercent: number;
  /** Review working time (SLA clock). Weekdays: 1 = Monday … 7 = Sunday. */
  workingHours: { timezone: 'Asia/Kolkata'; weekdays: number[]; start: string; end: string };
  holidays: string[];
  /** Working minutes per review gate. */
  reviewSlaMinutes: { authorization: number; validation: number; clinical: number };
}

export interface PlacementView {
  code: PlacementCode;
  name: string;
  description: string;
  scope: 'MANDAL' | 'CATEGORY';
  surfaces: string[];
  formats: string[];
  status: PlacementStatus;
  statusReason: string | null;
  sortOrder: number;
  /** From the rate card in force; null for P7 (not priced). */
  baseFare: string | null;
  capacityPerDay: number | null;
  version: number;
  updatedBy: string | null;
  updatedAt: string;
}

export interface UpdatePlacementInput {
  expectedVersion: number;
  reason: string;
  name?: string;
  description?: string;
  status?: 'ACTIVE' | 'PAUSED';
  statusReason?: string | null;
}

export interface RateCardView {
  id: string;
  revision: number;
  status: RateCardStatus;
  /** The card that prices quotes today (latest APPROVED with effectiveFrom ≤ today, IST). */
  inForce: boolean;
  effectiveFrom: string;
  config: RateCardConfig;
  note: string;
  proposedBy: string;
  updatedBy: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface RateCardListQuery {
  status?: RateCardStatus;
  cursor?: string;
  limit: number;
}

export interface ProposeRateCardInput {
  effectiveFrom: string;
  config: RateCardConfig;
  note: string;
}

export interface UpdateRateCardInput {
  expectedVersion: number;
  effectiveFrom?: string;
  config?: RateCardConfig;
  note?: string;
}

export interface DecideRateCardInput {
  expectedVersion: number;
  reason?: string;
}
