import type { ConsultMode } from '../../adapters/modes.js';

/** Value lists of the Prisma enums of this feature (drift-tested). */
export const VET_KINDS = ['FARMX', 'FREELANCE', 'COMPANY'] as const;
export const VET_STATUSES = ['ACTIVE', 'ON_LEAVE', 'BLOCKED', 'INACTIVE'] as const;
export const VET_SERVICE_TYPES = ['PANEL', 'FIELD'] as const;
export const VET_DOCUMENT_TYPES = ['CERTIFICATE', 'EDUCATION'] as const;

export type VetKind = (typeof VET_KINDS)[number];
export type VetStatus = (typeof VET_STATUSES)[number];
export type VetServiceType = (typeof VET_SERVICE_TYPES)[number];
export type VetDocumentType = (typeof VET_DOCUMENT_TYPES)[number];

export interface VetInput {
  kind: VetKind;
  nodeId?: string | null;
  userId?: string | null;
  name: string;
  photoUrl?: string | null;
  degrees: string[];
  title?: string | null;
  about?: string | null;
  specialities: string[];
  languages: string[];
  territoryCodes?: string[];
  serviceTypes: VetServiceType[];
  modes: ConsultMode[];
  clinicName?: string | null;
  clinicAddress?: string | null;
  practiceSince?: number | null;
  registrationNo: string;
  council: string;
  /** `YYYY-MM-DD` */
  registrationValidTill: string;
  /** ₹ with 2 decimals. Defaults to the `defaultFee` setting. */
  fee?: number;
}

export type VetUpdate = Partial<VetInput>;

export interface StatusChange {
  to: VetStatus;
  reason: string;
}

export interface DocumentInput {
  type: VetDocumentType;
  title: string;
  specialities?: string[];
  /** media-service receipt (purpose vet_document). Required for a CERTIFICATE. */
  receipt?: string;
  isPublic?: boolean;
  sortOrder?: number;
}

export interface DocumentUpdate {
  title?: string;
  specialities?: string[];
  isPublic?: boolean;
  sortOrder?: number;
}

/** What a vet may change on their own profile (presentation only). */
export interface DoctorProfileUpdate {
  photoUrl?: string | null;
  about?: string | null;
  languages?: string[];
  clinicName?: string | null;
  clinicAddress?: string | null;
}

export interface AdminListQuery {
  status?: VetStatus;
  kind?: VetKind;
  nodeId?: string;
  q?: string;
  cursor?: string;
  limit: number;
}

/** D-81: pause / resume the linked account's doctor access. */
export interface AppAccessChange {
  action: 'SUSPEND' | 'RESTORE';
  reason: string;
}

/** D-81: a certificate / degree file the vet adds in the app (private until staff publish it). */
export interface MyDocumentInput {
  type: VetDocumentType;
  title: string;
  specialities?: string[];
  /** media-service receipt (purpose vet_document) uploaded by the vet. */
  receipt: string;
}

/** D-81: a renewed council registration sent by the vet. */
export interface RenewalInput {
  /** New valid-till (YYYY-MM-DD), later than today and than the current registration. */
  validTill: string;
  /** media-service receipt of the renewed certificate (purpose vet_document). */
  receipt: string;
}
