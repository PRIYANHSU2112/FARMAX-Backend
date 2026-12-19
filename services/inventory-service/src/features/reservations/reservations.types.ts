import type { StatsRange } from '@farmx/common/stats';

import type { PlannedShipment } from './reservations.sourcing.js';

export type ReservationStatus =
  'ACTIVE' | 'COMMITTED' | 'ISSUED' | 'RELEASED' | 'EXPIRED' | 'REJECTED';

export interface ReservationLineView {
  warehouseId: string;
  variantId: string;
  qty: number;
  releasedQty: number;
  issuedQty: number;
  /** Units held now: qty − releasedQty − issuedQty while ACTIVE / COMMITTED, else 0. */
  heldQty: number;
}

export interface ReservationView {
  id: string;
  orderRef: string;
  status: ReservationStatus;
  pinCode: string;
  expiresAt: Date;
  paymentRef: string | null;
  committedAt: Date | null;
  recoveredFromExpiry: boolean;
  expiredAt: Date | null;
  rejectedAt: Date | null;
  issuedAt: Date | null;
  releasedAt: Date | null;
  releaseReason: string | null;
  releasedByUserId: string | null;
  version: number;
  createdAt: Date;
  /** D-80 P5: shipments as planned at checkout (km, FarmX cost). Admin / internal only. */
  plannedShipments: PlannedShipment[];
  lines: ReservationLineView[];
}

export interface ReserveLineInput {
  variantId: string;
  qty: number;
}

export interface ReserveInput {
  /** The caller's order id. */
  orderRef: string;
  pinCode: string;
  lines: ReserveLineInput[];
  /** Hold time while unpaid (order `paymentWindowMinutes`); default = setting. */
  ttlSeconds?: number;
  /** D-57b routing facts (rules on value, district, distance). */
  routing?: {
    orderValue?: number | null;
    district?: string | null;
    stateCode?: string | null;
    lat?: number | null;
    lng?: number | null;
  };
  /** D-80: only warehouses in this GST state may ship (the quoted seller state). */
  sellerStateCode?: string;
}

export interface AvailabilityCheckInput {
  pinCode: string;
  routing?: ReserveInput['routing'];
  sellerStateCode?: string;
  lines: ReserveLineInput[];
}

export interface ReservationListQuery {
  cursor?: string;
  limit: number;
  status?: ReservationStatus;
  orderRef?: string;
}

/** GET /admin/inventory/reservations/stats */
/** D-76 #12: reserved lines (variants) of reservations whose primary node is `warehouseId`. */
export interface MatchRow {
  warehouseId: string;
  lines: number;
  matched: number;
}

export interface ReservationStats extends StatsRange {
  total: number;
  byStatus: Partial<Record<ReservationStatus, number>>;
}

export interface ReleaseInput {
  reason: string;
}
