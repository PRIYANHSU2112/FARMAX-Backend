import type { ConsultMode } from '../../adapters/modes.js';

export const APPLICATION_STATUSES = ['SUBMITTED', 'APPROVED', 'REJECTED'] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export interface ApplicationDocumentInput {
  type: 'CERTIFICATE' | 'EDUCATION';
  title: string;
  /** media-service receipt (purpose vet_document) uploaded by the applicant. */
  receipt: string;
}

export interface ApplicationInput {
  name: string;
  email?: string | null;
  degrees: string[];
  title?: string | null;
  about?: string | null;
  specialities: string[];
  languages: string[];
  territoryCodes?: string[];
  modes: ConsultMode[];
  practiceSince?: number | null;
  clinicName?: string | null;
  clinicAddress?: string | null;
  registrationNo: string;
  council: string;
  registrationValidTill: string;
  /** At least one CERTIFICATE (the council registration). */
  documents: ApplicationDocumentInput[];
}

export interface ApproveInput {
  /** The INTERNAL staff account the vet will sign in with (doctor panel). */
  userId: string;
  kind: 'WAREHOUSE' | 'FREELANCE';
  nodeId?: string | null;
  serviceTypes: ('PANEL' | 'FIELD')[];
  /** Defaults to the `defaultFee` setting. */
  fee?: number;
}

/** A stored application file (private media key from a verified receipt). */
export interface StoredDocument {
  type: 'CERTIFICATE' | 'EDUCATION';
  title: string;
  key: string;
  mime: string;
  size: number;
}
