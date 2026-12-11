export const RETURN_STATUSES = [
  'REQUESTED',
  'APPROVED',
  'PICKUP_SCHEDULED',
  'PICKED_UP',
  'RECEIVED',
  'INSPECTED',
  'SETTLEMENT_PENDING',
  'SETTLED',
  'CLOSED',
  'REJECTED',
  'CANCELLED',
] as const;
export type ReturnStatus = (typeof RETURN_STATUSES)[number];
export type ReturnType = 'CUSTOMER_RETURN' | 'RTO';

export const CNR_STATUSES = [
  'DRAFT',
  'PENDING_APPROVAL',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
] as const;
export type CnrStatus = (typeof CNR_STATUSES)[number];
export type CnrMode = 'REFUND' | 'CREDIT_ONLY';

export const RETURN_REASONS = [
  'DAMAGED_IN_TRANSIT',
  'WRONG_ITEM',
  'EXPIRED_OR_SHORT_EXPIRY',
  'QUALITY_ISSUE',
  'NOT_REQUIRED',
  'COLD_CHAIN_BREAK',
  'OTHER',
] as const;
export const CNR_REASONS = [
  'RETURN',
  'RTO',
  'PRICE_CORRECTION',
  'SHORT_SUPPLY',
  'QUALITY_ISSUE',
  'OTHER',
] as const;

export interface ReturnListQuery {
  status?: ReturnStatus;
  type?: ReturnType;
  orderId?: string;
  q?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit: number;
}

export interface CnrListQuery {
  status?: CnrStatus;
  orderId?: string;
  returnId?: string;
  q?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit: number;
}

export interface LineQty {
  orderLineNo: number;
  qty: number;
}

export interface ReturnCreateInput {
  orderId: string;
  shipmentId: string;
  lines: LineQty[];
  reasonCode: string;
  remarks?: string;
}

export interface CnrCreateInput {
  orderId: string;
  shipmentId: string;
  lines: LineQty[];
  mode: CnrMode;
  reasonCode: string;
  reason: string;
}

/** Warehouse return status → order return status while the goods are with the warehouse. */
export const FROM_WAREHOUSE: Record<string, ReturnStatus | undefined> = {
  EXPECTED: 'APPROVED',
  PICKUP_SCHEDULED: 'PICKUP_SCHEDULED',
  PICKED_UP: 'PICKED_UP',
  RECEIVED: 'RECEIVED',
  INSPECTED: 'INSPECTED',
  CLOSED: 'INSPECTED',
  CANCELLED: 'CANCELLED',
};

/** Statuses the warehouse snapshot may still move (forward only, by this order). */
export const MIRRORED: readonly ReturnStatus[] = [
  'APPROVED',
  'PICKUP_SCHEDULED',
  'PICKED_UP',
  'RECEIVED',
  'INSPECTED',
];
