/** D-80: a projected warehouse (warehouse.upserted.v1) as delivery lanes need it. */
export interface LaneWarehouse {
  warehouseId: string;
  code: string;
  name: string;
  type: string;
  status: string;
  stateCode: string;
  district: string | null;
  pinCode: string;
  lat: number | null;
  lng: number | null;
  hasColdChain: boolean;
  servesAllPins: boolean;
  allPinsPriority: number;
}

/** One row of the All-India PIN centroid import (India Post directory, averaged per PIN). */
export interface PincodeGeoRow {
  pinCode: string;
  lat: number | null;
  lng: number | null;
  district: string | null;
  stateCode: string | null;
}

export interface GeoImportResult {
  rows: number;
  upserted: number;
  /** Rows kept because an admin corrected them (source ADMIN). */
  keptAdmin: number;
  /** PINs without coordinates (district average used for their lanes, phase 3). */
  withoutCoordinates: number;
}

// ── D-80 P3 draft rate rows (admin-editable; a publish freezes them into a snapshot) ──

export interface VehicleTypeRow {
  id: string;
  code: string;
  name: string;
  maxGrams: number;
  maxKm: number | null;
  coldCapable: boolean;
  isCourier: boolean;
  /** P8: drops that cover the vehicle's day cost (a dispatch hint); null = no minimum. */
  minDrops: number | null;
  status: 'ACTIVE' | 'PAUSED';
  warehouseIds: string[];
  version: number;
  updatedBy: string;
  updatedAt: Date;
}

export interface CostRow {
  id: string;
  vehicleTypeId: string;
  warehouseId: string | null;
  perKmPaise: number;
  driverPaise: number;
  helperPaise: number;
  tollsPaise: number;
  routeKm: number;
  drops: number;
  version: number;
  updatedBy: string;
  updatedAt: Date;
}

export interface CardRow {
  id: string;
  vehicleTypeId: string;
  warehouseId: string | null;
  kind: 'NORMAL' | 'COLD';
  basePaise: number;
  includedGrams: number;
  perKmPaise: number;
  routeShareBp: number;
  perExtraKgPaise: number;
  distanceBands: { overKm: number; addPaise: number }[];
  version: number;
  updatedBy: string;
  updatedAt: Date;
}

export interface CourierRow {
  id: string;
  upToKm: number | null;
  bands: { upToGrams: number; chargePaise: number; costPaise: number }[];
  extraChargePaise: number;
  extraCostPaise: number;
  updatedAt: Date;
}

export interface BulkRow {
  id: string;
  warehouseId: string | null;
  upToKm: number | null;
  perTonnePaise: number;
  minPaise: number;
  updatedAt: Date;
}

export interface SettingsRow {
  minFeePaise: number;
  volumetricDivisor: number;
  bulkKg: number;
  defaultGrams: number;
  defaultGramsByCategory: Record<string, number>;
  fuelBasePaise: number;
  fuelStepPaise: number;
  fuelStepBp: number;
  failedDeliveryBp: number;
  handlingPaise: number;
  latePenaltyPaise: number;
  roadFactorBp: number;
  baseDeliveryDays: number;
  kmPerExtraDay: number;
  version: number;
  updatedBy: string | null;
  updatedAt: Date;
}

export interface PublishRow {
  id: string;
  version: number | null;
  status: 'PENDING' | 'PUBLISHED' | 'REJECTED' | 'CANCELLED';
  snapshot: unknown;
  reason: string;
  requestedBy: string;
  requestedAt: Date;
  decidedBy: string | null;
  decidedAt: Date | null;
  decisionReason: string | null;
}

export interface LaneRow {
  warehouseId: string;
  pinCode: string;
  roadKm: number;
  deliveryDays: number;
  outOfRoutePaise: number;
  estimated: boolean;
  source: 'AUTO' | 'ADMIN';
  laneVersion: number;
}
