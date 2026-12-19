/** Read model of one product-service variant + its pricing-service price (decimal strings). */
export interface VariantFacts {
  variantId: string;
  productId: string | null;
  sku: string | null;
  name: string | null;
  categoryId: string | null;
  categoryPath: string[];
  brandId: string | null;
  hsnCode: string | null;
  gstRate: string | null;
  sellingPrice: string | null;
  temperatureClass: string;
  /** D-80: gross grams + pack size in mm (billable weight); null = unknown. */
  weightGrams: number | null;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  isActive: boolean;
  minOrderQty: number;
  /** null = no per-line limit. */
  maxOrderQty: number | null;
  isPrescriptionRequired: boolean;
  /** inventory-service sellable quantity; null = unknown (never blocks). */
  availableQty: number | null;
  /** False while only a price has arrived. */
  hasFacts: boolean;
}

/** Read model of one farm-service farm (farm.facts_changed.v1). */
export interface FarmFacts {
  farmId: string;
  ownerUserId: string;
  farmCode: string | null;
  name: string;
  category: string;
  productionTypes: string[];
  gstin: string | null;
  stateCode: string | null;
  territoryCode: string | null;
  pinCode: string | null;
  status: string;
  sourceVersion: number;
}

/** A variant with everything checkout needs (sellable variant: facts, active, price, HSN, GST rate). */
export type SellableVariant = VariantFacts & {
  productId: string;
  sellingPrice: string;
  hsnCode: string;
  gstRate: string;
};

/** Same rule for the cart, offers and the price preview. */
export const isSellable = (v: VariantFacts | undefined): v is SellableVariant =>
  v !== undefined &&
  v.hasFacts &&
  v.isActive &&
  v.productId !== null &&
  v.sellingPrice !== null &&
  v.hsnCode !== null &&
  v.gstRate !== null;

/** D-80: read model of one warehouse-service warehouse (warehouse.upserted.v1). */
export interface WarehouseFacts {
  warehouseId: string;
  code: string;
  name: string;
  type: string;
  /** SETUP · ACTIVE · LIMITED · INACTIVE (the fee uses ACTIVE only). */
  status: string;
  /** 2-digit GST state code. */
  stateCode: string;
  gstin: string | null;
  pinCode: string;
  lat: number | null;
  lng: number | null;
  hasColdChain: boolean;
  servesAllPins: boolean;
  allPinsPriority: number;
  priority: number;
}

/** D-80 backfill 1: weight + pack dims of a variant at product-service facts `version`. */
export interface VariantShipping {
  variantId: string;
  weightGrams: number | null;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  version: number;
}
