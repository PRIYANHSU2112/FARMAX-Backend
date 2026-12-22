import type { App } from '../../middleware/http.js';

export const LEGAL_KINDS = [
  'PRIVACY_POLICY',
  'TERMS',
  'REFUND_POLICY',
  'SHIPPING_POLICY',
  // D-67: driver app payout policy (publish it for app LOGISTICS).
  'PAYOUT_POLICY',
  // D-81: account deletion steps (the Play Store link `/v1/legal/ACCOUNT_DELETION/page`).
  'ACCOUNT_DELETION',
] as const;
export type LegalKind = (typeof LEGAL_KINDS)[number];

export interface LegalSection {
  heading: string;
  body: string;
}

export interface LegalView {
  id: string;
  kind: LegalKind;
  app: App | null;
  version: number;
  title: string;
  intro: string | null;
  sections: LegalSection[];
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  effectiveFrom: Date | null;
  publishedAt: Date | null;
  publishedBy: string | null;
  updatedAt: Date;
}

export interface LegalDraftInput {
  kind: LegalKind;
  app?: App | null;
  title: string;
  intro?: string | null;
  sections: LegalSection[];
  effectiveFrom?: Date | null;
}
