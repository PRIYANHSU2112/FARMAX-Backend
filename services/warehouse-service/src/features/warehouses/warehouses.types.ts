import type { CursorQuery } from '@farmx/common/types';

import type { StockFigures } from '../stats/index.js';

export const WAREHOUSE_TYPES = ['MOTHER', 'DEPOT'] as const;
export type WarehouseType = (typeof WAREHOUSE_TYPES)[number];

export const WAREHOUSE_STATUSES = ['SETUP', 'ACTIVE', 'LIMITED', 'INACTIVE'] as const;
export type WarehouseStatus = (typeof WAREHOUSE_STATUSES)[number];

export const TEMP_CLASSES = ['AMB', 'AMB_CTL', 'CC_REF', 'CC_FRZ', 'HAZ'] as const;
export type TempClass = (typeof TEMP_CLASSES)[number];

/** Fields an imported warehouse may still list in `reviewFields`. */
export const REVIEWABLE_FIELDS = [
  'district',
  'managerUserId',
  'capacityKg',
  'temperatureClasses',
] as const;

/** One row of `warehouse_warehouses` (decimals as strings). */
export interface WarehouseRecord {
  id: string;
  code: string;
  name: string;
  type: WarehouseType;
  status: WarehouseStatus;
  parentWarehouseId: string | null;
  managerUserId: string | null;
  phone: string | null;
  email: string | null;
  addressLine: string;
  landmark: string | null;
  city: string;
  district: string | null;
  stateCode: string;
  /** D-77: GSTIN (checksum-validated); decides challan vs stock-transfer invoice. */
  gstin: string | null;
  pinCode: string;
  latitude: string | null;
  longitude: string | null;
  tagline: string | null;
  totalAreaSqft: number | null;
  capacityKg: string | null;
  temperatureClasses: TempClass[];
  isAllocatable: boolean;
  priority: number;
  /** D-80: serves every PIN beyond its coverage list, at `allPinsPriority`. */
  servesAllPins: boolean;
  allPinsPriority: number;
  timezone: string;
  statusReason: string | null;
  statusChangedAt: Date | null;
  activatedAt: Date | null;
  importedAt: Date | null;
  reviewFields: string[];
  version: number;
  coverageVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

/** D-78 C52: firm document types on Add Warehouse. */
export const WAREHOUSE_DOC_TYPES = ['GST_CERTIFICATE', 'ADDRESS_PROOF', 'AGREEMENT'] as const;
export type WarehouseDocType = (typeof WAREHOUSE_DOC_TYPES)[number];

export interface WarehouseDocumentInput {
  docType: WarehouseDocType;
  /** media-service upload receipt (purpose wms_document). */
  receipt: string;
}

export interface WarehouseDocumentView {
  docType: WarehouseDocType;
  mime: string;
  sizeBytes: number;
  fileName: string | null;
  uploadedAt: string;
  /** 5-minute signed URL (null when media-service is unreachable). */
  url: string | null;
}

/** D-78 D11: bank account as entered (account number is encrypted at rest). */
export interface BankAccountInput {
  holderName: string;
  accountNumber: string;
  ifsc: string;
  /** media-service upload receipt of the cheque / passbook (purpose wms_document). */
  proofReceipt?: string | null;
}

export interface SetBankAccountInput extends BankAccountInput {
  /** 0 when the warehouse has no account yet. */
  expectedVersion: number;
  reason: string;
}

/** Masked: what every warehouse viewer sees. */
export interface BankAccountMasked {
  holderName: string;
  ifsc: string;
  last4: string;
  proofUploaded: boolean;
  version: number;
  updatedAt: string;
}

/** Full view (warehouse.bank_manage, audited). */
export interface BankAccountFull extends BankAccountMasked {
  accountNumber: string;
  proofUrl: string | null;
}

export interface ManagerView {
  userId: string;
  fullName: string | null;
  phone: string | null;
  email: string | null;
}

export interface SetupStep {
  key: 'details' | 'serviceArea' | 'storage' | 'calendar' | 'review';
  done: boolean;
  /** What is missing (human-readable). */
  issues: string[];
}

/** W2.03 header / W2.02 review / GET /:id. */
export interface WarehouseView extends Omit<WarehouseRecord, 'statusChangedAt' | 'activatedAt'> {
  stateName: string | null;
  manager: ManagerView | null;
  statusChangedAt: string | null;
  activatedAt: string | null;
  setup: { done: number; total: number; steps: SetupStep[] };
  /** Latest stock snapshot (null until the first refresh). */
  stock: StockFigures | null;
  /** usedKg ÷ capacityKg × 100; null without capacity or snapshot. */
  capacityUsedPct: number | null;
  /** D-78 C52. */
  documents: WarehouseDocumentView[];
  /** D-78 D11: masked; null when none is stored. */
  bankAccount: BankAccountMasked | null;
}

/** W2.01 table row. Stock and utilisation come from the latest stock snapshot (null before it). */
export interface WarehouseListItem {
  id: string;
  code: string;
  name: string;
  type: WarehouseType;
  status: WarehouseStatus;
  city: string;
  district: string | null;
  stateCode: string;
  stateName: string | null;
  manager: ManagerView | null;
  capacityKg: string | null;
  isAllocatable: boolean;
  reviewPending: boolean;
  setup: { done: number; total: number };
  stockUnits: number | null;
  usedKg: string | null;
  capacityUsedPct: number | null;
  /** < 100 → "based on X% of stock with known weight". */
  weightKnownPct: number | null;
  updatedAt: string;
}

export interface WarehouseListQuery extends CursorQuery {
  q?: string;
  type?: WarehouseType;
  status?: WarehouseStatus;
  stateCode?: string;
  city?: string;
}

/** Capacity as entered on the form; stored in kg. */
export interface CapacityInput {
  value: number;
  unit: 'KG' | 'TONNES';
}

export interface CreateWarehouseInput {
  code: string;
  name: string;
  type: WarehouseType;
  parentWarehouseId?: string | null;
  managerUserId?: string | null;
  phone?: string | null;
  email?: string | null;
  addressLine: string;
  landmark?: string | null;
  city: string;
  district: string;
  stateCode: string;
  gstin?: string | null;
  pinCode: string;
  latitude?: number | null;
  longitude?: number | null;
  tagline?: string | null;
  totalAreaSqft?: number | null;
  capacity?: CapacityInput | null;
  temperatureClasses: TempClass[];
  isAllocatable?: boolean;
  priority?: number;
  servesAllPins?: boolean;
  allPinsPriority?: number;
  /** D-78 C52: one file per type; a type sent again replaces its file. */
  documents?: WarehouseDocumentInput[];
  /** D-78 D11: needs GLOBAL warehouse.bank_manage. */
  bankAccount?: BankAccountInput;
}

export interface UpdateWarehouseInput extends Partial<
  Omit<CreateWarehouseInput, 'code' | 'district' | 'bankAccount'>
> {
  expectedVersion: number;
  district?: string | null;
  /** Imported values confirmed as correct without changing them (cleared from reviewFields). */
  confirm?: (typeof REVIEWABLE_FIELDS)[number][];
  reason?: string;
}

export type StatusAction = 'activate' | 'limit' | 'deactivate' | 'reactivate';

export interface StatusInput {
  expectedVersion: number;
  reason?: string;
}

export interface WarehouseSummary {
  total: number;
  byType: Record<WarehouseType, number>;
  byStatus: Record<WarehouseStatus, number>;
  /** Sum of the capacities that are set. */
  totalCapacityKg: string;
  /** On-hand units over the visible warehouses (latest snapshots). */
  totalStockUnits: number;
  usedCapacityKg: string;
  /** Used kg of warehouses WITH a capacity ÷ their total capacity; null when none has one. */
  capacityUsedPct: number | null;
  /** Unit-weighted share of stock with a known pack weight. */
  weightKnownPct: number | null;
  asOf: string | null;
}
