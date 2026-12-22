import type { ConsultMode } from '../../adapters/modes.js';

/** Value lists of the Prisma enums of this feature (drift-tested). */
export const APPLICATION_STATUSES = [
  'SUBMITTED',
  'APPROVED',
  'REJECTED',
  'UNDER_REVIEW',
  'NEEDS_CHANGES',
  'WITHDRAWN',
  'DRAFT',
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export const APPLICATION_SOURCES = ['FARMER_APP', 'VET_APP'] as const;
export type ApplicationSource = (typeof APPLICATION_SOURCES)[number];

export const INVITE_STATUSES = ['PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED'] as const;
export type InviteStatus = (typeof INVITE_STATUSES)[number];

/** The applicant's current application: one per applicant and per phone (partial uniques). */
export const OPEN_STATUSES: readonly ApplicationStatus[] = [
  'DRAFT',
  'SUBMITTED',
  'UNDER_REVIEW',
  'NEEDS_CHANGES',
];
/** The applicant edits fields and documents only here. */
export const EDITABLE_STATUSES: readonly ApplicationStatus[] = ['DRAFT', 'NEEDS_CHANGES'];
/** Staff may decide (approve / reject / request changes) from here. */
export const REVIEWABLE_STATUSES: readonly ApplicationStatus[] = ['SUBMITTED', 'UNDER_REVIEW'];

export type ApplicationDocumentType = 'CERTIFICATE' | 'EDUCATION';

/** Upper bounds the app shows (and the API enforces). */
export const APPLICATION_LIMITS = {
  documents: 10,
  degrees: 8,
  specialities: 12,
  languages: 10,
} as const;

/**
 * `PUT /vet/onboarding/application`: the wizard's fields. Send what changed; null clears.
 * Arrays replace. `name` is needed to start a new application.
 */
export interface DraftInput {
  name?: string;
  email?: string | null;
  degrees?: string[];
  title?: string | null;
  about?: string | null;
  specialities?: string[];
  languages?: string[];
  modes?: ConsultMode[];
  practiceSince?: number | null;
  clinicName?: string | null;
  clinicAddress?: string | null;
  serviceAreaNote?: string | null;
  photoUrl?: string | null;
  registrationNo?: string | null;
  council?: string | null;
  registrationValidTill?: string | null;
  currentStep?: number;
}

export interface SubmitInput {
  /** The `applicantDeclarations.version` the app showed (from /vet/onboarding/options). */
  declarationsVersion: string;
}

export interface DocumentInput {
  type: ApplicationDocumentType;
  title: string;
  /** media-service receipt (purpose vet_document) uploaded by the applicant. */
  receipt: string;
}

export interface ApproveInput {
  kind: 'FARMX' | 'FREELANCE';
  nodeId?: string | null;
  serviceTypes: ('PANEL' | 'FIELD')[];
  /** Defaults to the `defaultFee` setting. */
  fee?: number;
  /** Territories staff set from the applicant's service-area note. */
  territoryCodes?: string[];
  /** FARMER_APP applications only: an INTERNAL account (web doctor panel) … */
  userId?: string;
  /** … or the FarmX Vet app phone to invite (never the applicant's farmer number). */
  invitePhone?: string;
}

export interface InviteInput {
  vetId: string;
  /** E.164: the vet signs in to the FarmX Vet app with this number, then accepts. */
  phone: string;
}

/** A stored application file (private media key from a verified receipt). */
export interface StoredDocument {
  /** Absent on D-63 farmer-app rows. */
  id?: string;
  type: ApplicationDocumentType;
  title: string;
  key: string;
  mime: string;
  size: number;
}
