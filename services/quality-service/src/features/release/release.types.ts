export type DecisionKind = 'RELEASE' | 'QUARANTINE' | 'RECALL';

export const DECISION_KINDS = ['RELEASE', 'QUARANTINE', 'RECALL'] as const;
export const DECISION_STATUSES = ['APPLYING', 'APPLIED', 'PARTIAL', 'FAILED'] as const;

export interface DecisionListQuery {
  kind?: DecisionKind;
  status?: (typeof DECISION_STATUSES)[number];
  batchId?: string;
  cursor?: string;
  limit: number;
}

export interface DecisionInput {
  kind: DecisionKind;
  remarks: string;
  /** media-service upload receipts (photos / PDFs). */
  evidence?: string[];
  expectedVersion: number;
  /** D-77: RELEASE of a QUARANTINED batch names the investigation that cleared it (QI-…). */
  investigationRef?: string;
}

export type ItemState = 'REVIEWED' | 'PENDING' | 'FAILED';

export interface ChecklistItem {
  key: 'COA_VERIFIED' | 'SPEC_CHECKED' | 'BATCH_QR_MATCHED' | 'QA_APPROVAL';
  label: string;
  state: ItemState;
  detail: string | null;
}
