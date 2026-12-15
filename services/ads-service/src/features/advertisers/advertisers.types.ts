export type AdvertiserStatus = 'ACTIVE' | 'SUSPENDED' | 'CLOSED';

export const LICENCE_TYPES = [
  'DRUG_LICENCE',
  'MANUFACTURING_LICENCE',
  'FSSAI',
  'FERTILISER',
  'INSECTICIDE',
  'TRADE',
  'OTHER',
] as const;

export interface Licence {
  type: (typeof LICENCE_TYPES)[number];
  number: string;
  /** `YYYY-MM-DD` */
  expiresOn: string;
}

export interface BillingAddress {
  line1: string;
  line2?: string;
  city: string;
  district?: string;
  pinCode: string;
  state: string;
}

export interface AdvertiserView {
  id: string;
  name: string;
  legalName: string;
  gstin: string | null;
  stateCode: string;
  billingAddress: BillingAddress;
  licences: Licence[];
  licenceValidUntil: string | null;
  kycVerifiedAt: string | null;
  kycVerifiedBy: string | null;
  brandIds: string[];
  launchPartnerUntil: string | null;
  status: AdvertiserStatus;
  statusReason: string | null;
  closedAt: string | null;
  createdBy: string;
  /** D-79: vendor (warehouse vendor id) once linked; null = not linked yet. */
  vendorId: string | null;
  /** D-79: { categoryId: date | null } licence coverage from vendor-service (null = not linked). */
  licenceValidity: Record<string, string | null> | null;
  /** D-79: fields only vendor-service may change (linked advertisers); PATCH refuses them. */
  lockedFields: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdvertiserListQuery {
  status?: AdvertiserStatus;
  /** D-79: false = not linked to a vendor yet (the Unlinked advertisers queue). */
  linked?: boolean;
  /** Part of the trade or legal name. */
  q?: string;
  cursor?: string;
  limit: number;
}

export interface CreateAdvertiserInput {
  name: string;
  legalName: string;
  gstin?: string | null;
  /** "37" or "AP"; stored as the 2-digit GST state code. */
  stateCode: string;
  billingAddress: BillingAddress;
  licences: Licence[];
  brandIds: string[];
  launchPartnerUntil?: string | null;
  kycVerified?: boolean;
}

export interface UpdateAdvertiserInput extends Partial<CreateAdvertiserInput> {
  expectedVersion: number;
  reason: string;
  status?: 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
  statusReason?: string | null;
}

/** Studio brand kit: loaded into every template. */
export interface BrandKit {
  logoUrl: string | null;
  colors: string[];
  fonts: string[];
}
