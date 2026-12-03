/**
 * search-docs contract (D-66). Owner services answer search-service's hydration calls:
 *   GET /internal/<svc>/search-docs?kind=<kind>&ids=<id>&ids=<id>   (≤ 100 ids)
 *   GET /internal/<svc>/search-docs?kind=<kind>&after=<id>&limit=<n> (reindex paging, n ≤ 200)
 * Each answer is read in ONE REPEATABLE READ snapshot (`readSnapshot` in @farmx/database), and its
 * `asOf` is the external version search-service writes every doc and delete of the page with.
 * Owner-side ids and codes only: never phones, emails, addresses or clinical text.
 */

export const SEARCH_DOCS_MAX_IDS = 100;
export const SEARCH_DOCS_MAX_PAGE = 200;

export interface SearchDocsPage<T> {
  /** Owner DB clock at the start of the snapshot, µs since epoch, as a string (BigInt is not JSON). */
  asOf: string;
  docs: T[];
  /** Requested ids that must leave the index (each kind documents its own rule). */
  deleted: string[];
  /** `after` cursor of the next page; null = last page (always null for `ids`). */
  nextAfter: string | null;
}

/**
 * product-service `kind=product`. Deleted = soft-deleted or missing; DRAFT / PENDING_REVIEW /
 * SUSPENDED / inactive products stay with `isPublic=false` (staff with `catalogue.view` see them).
 */
export interface ProductSearchDocV1 {
  id: string;
  productCode: string;
  slug: string;
  name: string;
  genericName: string | null;
  shortDescription: string | null;
  description: string | null;
  indications: string | null;
  brandId: string;
  brandName: string;
  categoryId: string;
  manufacturerName: string | null;
  tags: string[];
  /** Active ingredient names. */
  ingredients: string[];
  /** Linked "Shop by Problem" diseases (live ones). */
  diseases: { id: string; name: string }[];
  /** OTC · G · H · H1 · X */
  drugSchedule: string;
  /** Medicine facet: a non-OTC schedule or a drug licence number. */
  isMedicine: boolean;
  isPrescriptionRequired: boolean;
  /** DRAFT · PENDING_REVIEW · PUBLISHED · SUSPENDED · DISCONTINUED */
  status: string;
  isActive: boolean;
  /** PUBLISHED + active + not deleted. */
  isPublic: boolean;
  /** Variants that are not deleted (inactive ones included, flagged). */
  variants: { id: string; sku: string; barcode: string | null; name: string; isActive: boolean }[];
  imageUrl: string | null;
  /** Decimal strings (rupees), null = no price yet. */
  minPrice: string | null;
  maxPrice: string | null;
  ratingAvg: string | null;
  ratingCount: number;
}

/** product-service `kind=disease`. Deleted = soft-deleted or missing; inactive stays (`isPublic=false`). */
export interface DiseaseSearchDocV1 {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  iconUrl: string | null;
  isActive: boolean;
  isPublic: boolean;
}

/** warehouse-service `kind=warehouse`. Deleted = soft-deleted (discarded drafts) or missing. */
export interface WarehouseSearchDocV1 {
  id: string;
  code: string;
  name: string;
  /** MOTHER · DEPOT */
  type: string;
  status: string;
  city: string;
  district: string | null;
  stateCode: string;
  pinCode: string;
}

/**
 * warehouse-service `kind=stock`: one row per warehouse × variant, id `<warehouseId>:<variantId>`.
 * Deleted = summary row missing; zero stock stays. Product names come from product-service.
 */
export interface StockSearchDocV1 {
  id: string;
  warehouseId: string;
  variantId: string;
  available: number;
  reserved: number;
  qcHold: number;
  quarantined: number;
  damaged: number;
  expired: number;
  nearExpiry: number;
  lastMovementAt: string | null;
}

/** order-service. Deleted = row missing (every status stays, cancelled and failed included). */
export interface OrderSearchDocV1 {
  id: string;
  orderNo: string;
  status: string;
  paymentStatus: string;
  /** The buyer (ACL: customers find their own orders). */
  customerUserId: string;
  farmId: string;
  /** Rupees with paise. */
  grandTotal: string;
  placedAt: string;
  /** Delivery district / PIN only (no name, phone or street). */
  district: string | null;
  pinCode: string | null;
  /** Line snapshots as ordered (historical names, never re-read). */
  lines: { sku: string; name: string }[];
}

/**
 * vet-service. Deleted = row missing or never issued (DRAFT). Every issued status stays; the live
 * status is shown by vet-service when the card is opened, so it is not indexed.
 */
export interface PrescriptionSearchDocV1 {
  id: string;
  rxNo: string;
  farmId: string;
  /** ACL: the farmer finds their own prescriptions. */
  farmerUserId: string;
  /** ACL: the issuing vet's staff user (null = not linked to a login). */
  vetUserId: string | null;
  issuedAt: string;
  validTill: string | null;
  /** Product names of the Rx lines (no doses, no diagnosis). */
  drugs: string[];
}
