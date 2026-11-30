/**
 * Value lists of the Prisma enums used by this feature. Validation and services may not import the
 * database client (lint), so the lists live here and `tests/unit/enums.test.ts` asserts they equal
 * the generated Prisma enums (the API and the DB never drift).
 */
export const SHED_HOUSINGS = ['CAGE', 'DEEP_LITTER', 'SLATTED', 'OTHER'] as const;
export const SHED_STATUSES = ['ACTIVE', 'INACTIVE', 'ARCHIVED'] as const;
export const BIRD_TYPES = ['LAYER', 'BROILER', 'BREEDER', 'PULLET', 'COCKEREL'] as const;
export const FLOCK_STATUSES = ['ACTIVE', 'DEPLETED', 'SOLD', 'CLOSED'] as const;
export const ADJUSTMENT_TYPES = [
  'MORTALITY',
  'CULL',
  'SALE',
  'TRANSFER_IN',
  'TRANSFER_OUT',
  'CORRECTION',
] as const;
export const ADJUSTMENT_SOURCES = ['FARMER', 'VET', 'ADMIN'] as const;

export type ShedHousing = (typeof SHED_HOUSINGS)[number];
export type ShedStatus = (typeof SHED_STATUSES)[number];
export type BirdType = (typeof BIRD_TYPES)[number];
export type FlockStatus = (typeof FLOCK_STATUSES)[number];
export type AdjustmentType = (typeof ADJUSTMENT_TYPES)[number];
export type AdjustmentSource = (typeof ADJUSTMENT_SOURCES)[number];

/** Terminal flock statuses a farmer can close a flock with. */
export const CLOSE_STATUSES = ['DEPLETED', 'SOLD', 'CLOSED'] as const;
export type CloseStatus = (typeof CLOSE_STATUSES)[number];

export interface ShedInput {
  name: string;
  housing?: ShedHousing;
  capacity?: number | null;
}

export interface ShedUpdate {
  name?: string;
  housing?: ShedHousing;
  capacity?: number | null;
  /** ACTIVE ⇄ INACTIVE only (archive has its own route). */
  status?: 'ACTIVE' | 'INACTIVE';
}

export interface FlockInput {
  birdType: BirdType;
  breed?: string | null;
  /** `YYYY-MM-DD` (IST), not in the future. */
  placedOn: string;
  ageAtPlacementDays?: number;
  initialStrength: number;
  avgWeightKg?: number | null;
  weighedOn?: string | null;
}

export interface FlockUpdate {
  breed?: string | null;
  avgWeightKg?: number | null;
  weighedOn?: string | null;
}

export interface FlockClose {
  status: CloseStatus;
  reason?: string;
}

/**
 * One ledger entry as the farmer sends it. Losses and transfers carry a positive `count`
 * (MORTALITY may be 0: "no deaths today"); a CORRECTION carries a signed `delta` plus the type it
 * corrects and a reason.
 */
export interface AdjustmentInput {
  type: AdjustmentType;
  effectiveDate: string;
  count?: number;
  delta?: number;
  correctsType?: Exclude<AdjustmentType, 'CORRECTION'>;
  correctsAdjustmentId?: string;
  reason?: string;
}
