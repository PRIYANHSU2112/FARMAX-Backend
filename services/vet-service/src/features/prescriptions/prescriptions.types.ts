import { defineTransitions } from '../../adapters/transitions.js';

/** Enum value lists of the prescriptions feature (same order as the Prisma enums; drift-tested). */
export const RX_STATUSES = [
  'DRAFT',
  'ACTIVE',
  'PARTLY_DISPENSED',
  'FULLY_DISPENSED',
  'EXPIRED',
  'CANCELLED',
  'SUPERSEDED',
] as const;
export type RxStatus = (typeof RX_STATUSES)[number];

export const RX_SOURCES = ['PANEL', 'OUTSIDE_COUNTERSIGNED'] as const;
export const RX_ROUTES = [
  'WATER',
  'FEED',
  'ORAL',
  'INJECTION',
  'SPRAY',
  'EYE_DROP',
  'TOPICAL',
] as const;
export type RxRoute = (typeof RX_ROUTES)[number];
export const RX_FREQUENCIES = [
  'ONCE',
  'DAILY',
  'TWICE_DAILY',
  'THRICE_DAILY',
  'ALTERNATE_DAYS',
  'WEEKLY',
] as const;
export type RxFrequency = (typeof RX_FREQUENCIES)[number];
export const DOSE_UNITS = [
  'MG_PER_KG_PER_DAY',
  'MG_PER_KG_PER_DOSE',
  'ML_PER_L_WATER',
  'G_PER_L_WATER',
  'G_PER_KG_FEED',
  'DOSE_PER_BIRD',
] as const;
export type DoseUnit = (typeof DOSE_UNITS)[number];
export const RX_WARNING_TYPES = ['DUPLICATE_THERAPY', 'INTERACTION', 'OFF_LABEL'] as const;
export type RxWarningType = (typeof RX_WARNING_TYPES)[number];
export const RX_WARNING_STATUSES = ['SHOWN', 'OVERRIDDEN', 'CHANGED'] as const;
export const OUTSIDE_RX_STATUSES = [
  'UPLOADED',
  'UNDER_REVIEW',
  'COUNTERSIGNED',
  'REJECTED',
] as const;
export type OutsideRxStatus = (typeof OUTSIDE_RX_STATUSES)[number];
export const SHARE_TOKEN_KINDS = ['RX', 'SAFE_DATES'] as const;

/** Rx that count as "in force" (duplicate-therapy check, home count, dispensing in phase 6). */
export const LIVE_RX: readonly RxStatus[] = ['ACTIVE', 'PARTLY_DISPENSED', 'FULLY_DISPENSED'];

/**
 * Prescription state machine. Issue = sign (DRAFT → ACTIVE). Dispensing moves ACTIVE → PARTLY →
 * FULLY and reversals move back (phase 6). Cancel / supersede are never blocked (#33).
 */
export const RX_TRANSITIONS = defineTransitions<RxStatus>('prescription', [
  { from: 'DRAFT', to: 'ACTIVE' },
  { from: 'DRAFT', to: 'CANCELLED' },
  { from: 'ACTIVE', to: 'PARTLY_DISPENSED' },
  { from: 'ACTIVE', to: 'FULLY_DISPENSED' },
  { from: 'PARTLY_DISPENSED', to: 'FULLY_DISPENSED' },
  { from: 'FULLY_DISPENSED', to: 'PARTLY_DISPENSED' },
  { from: 'PARTLY_DISPENSED', to: 'ACTIVE' },
  { from: 'FULLY_DISPENSED', to: 'ACTIVE' },
  { from: 'ACTIVE', to: 'EXPIRED' },
  { from: 'PARTLY_DISPENSED', to: 'EXPIRED' },
  { from: 'ACTIVE', to: 'CANCELLED' },
  { from: 'PARTLY_DISPENSED', to: 'CANCELLED' },
  { from: 'FULLY_DISPENSED', to: 'CANCELLED' },
  { from: 'ACTIVE', to: 'SUPERSEDED' },
  { from: 'PARTLY_DISPENSED', to: 'SUPERSEDED' },
  { from: 'FULLY_DISPENSED', to: 'SUPERSEDED' },
]);

/** Outside Rx: uploaded → assigned to a reviewer → countersigned (a normal Rx) | rejected. */
export const OUTSIDE_RX_TRANSITIONS = defineTransitions<OutsideRxStatus>('outside_rx', [
  { from: 'UPLOADED', to: 'UNDER_REVIEW' },
  { from: 'UPLOADED', to: 'REJECTED' },
  { from: 'UNDER_REVIEW', to: 'COUNTERSIGNED' },
  { from: 'UNDER_REVIEW', to: 'REJECTED' },
]);

export interface FlockInput {
  flockId: string;
  /** Birds treated (≤ the live count; default = the live count). */
  affectedCount?: number;
}

export interface ItemInput {
  variantId: string;
  dose: string;
  doseUnit: DoseUnit;
  route: RxRoute;
  frequency: RxFrequency;
  durationDays: number;
  /** Required for mg/kg doses when the flock has no recorded weight. */
  avgWeightKg?: string;
  waterLitresPerDay?: string;
  feedKgPerDay?: string;
  /** Only ever ABOVE the label value (422 below it); required when the label is not stated. */
  withdrawalEggDays?: number;
  withdrawalMeatDays?: number;
  /** When the formula cannot convert to the pack unit, the vet states the quantity. */
  quantityOverride?: string;
  overrideReason?: string;
  instructions?: string;
}

export interface DraftInput {
  farmId: string;
  consultationId?: string;
  provisionalDiagnosis: string;
  isAntimicrobial?: boolean;
  notes?: string;
  validDays?: number;
  flocks: FlockInput[];
  items: ItemInput[];
  repeat?: { everyDays: number; totalCycles: number };
  supersedesId?: string;
}

export interface WarningAck {
  type: RxWarningType;
  lineNo?: number;
  overrideReason: string;
}

export interface FarmerListQuery {
  farmId: string;
  filter: 'ALL' | 'ACTIVE' | 'PARTLY_DISPENSED' | 'ANTIMICROBIAL';
  cursor?: string;
  limit: number;
}

export interface AdminRxQuery {
  status?: RxStatus;
  vetId?: string;
  farmId?: string;
  antimicrobial?: boolean;
  from?: string;
  to?: string;
  cursor?: string;
  limit: number;
}

export interface OutcomeInput {
  initialAssessment?: string | null;
  recoveryRatePct?: string | null;
  mortalityStoppedDay?: number | null;
  waterIntakePct?: string | null;
  notes?: string | null;
  clearanceCertifiedOn?: string | null;
  clearanceText?: string | null;
}

export interface TemplateInput {
  name: string;
  diseaseCode?: string | null;
  notes?: string | null;
  items: {
    variantId: string;
    dose: string;
    doseUnit: DoseUnit;
    route: RxRoute;
    frequency: RxFrequency;
    durationDays: number;
    withdrawalEggDays?: number | null;
    withdrawalMeatDays?: number | null;
    instructions?: string | null;
  }[];
}

export interface OutsideInput {
  farmId: string;
  flockId?: string;
  files: string[];
  note?: string;
}
