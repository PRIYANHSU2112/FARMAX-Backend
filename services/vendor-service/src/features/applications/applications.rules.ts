import type { ApplicationRow, DocumentRow, RegistryRow } from './applications.repository.js';

/** Statuses in which the applicant may still change data and files. */
export const EDITABLE = ['DRAFT', 'ABANDONED', 'RETURNED'] as const;

export interface DocTypeLite {
  key: string;
  label: string;
  kind: string;
  categoryIds: string[];
  mandatory: boolean;
  requiresExpiry: boolean;
  active: boolean;
}

/** 10-digit Indian mobile or E.164 → E.164; null when neither. */
export const toE164 = (raw: string): string | null => {
  const v = raw.replace(/[\s-]/g, '');
  if (/^[6-9]\d{9}$/.test(v)) return `+91${v}`;
  if (/^\+91[6-9]\d{9}$/.test(v)) return v;
  return null;
};

/** What the applicant sees back: the national number for +91. */
export const displayMobile = (e164: string): string => (e164.startsWith('+91') ? e164.slice(3) : e164);

export const maskPhone = (e164: string): string => (e164.length < 8 ? '••••' : `${e164.slice(0, 3)}••••••${e164.slice(-4)}`);

export const maskEmail = (email: string): string => email.replace(/^(.)[^@]*(@.*)$/, '$1•••$2');

/** Document types the application must carry for its categories (any kind), in master order. */
export const requiredTypes = (types: readonly DocTypeLite[], categoryIds: readonly string[]): DocTypeLite[] =>
  types.filter(
    (t) =>
      t.active &&
      t.mandatory &&
      // A LICENCE type with no categories binds none (same rule as licence coverage); other kinds with none apply to all.
      (t.categoryIds.length === 0 ? t.kind !== 'LICENCE' : t.categoryIds.some((c) => categoryIds.includes(c))),
  );

/** Mandatory types with no live file (UPLOADED / ACCEPTED). A RETURNED file still counts as missing. */
export const missingTypes = (types: readonly DocTypeLite[], categoryIds: readonly string[], docs: readonly Pick<DocumentRow, 'type' | 'status'>[]): DocTypeLite[] => {
  const have = new Set(docs.filter((d) => d.status === 'UPLOADED' || d.status === 'ACCEPTED').map((d) => d.type));
  return requiredTypes(types, categoryIds).filter((t) => !have.has(t.key));
};

/** Why the application cannot be submitted yet (empty = it can). */
export const submitBlockers = (app: Pick<ApplicationRow, 'mobileVerifiedAt' | 'signatoryName' | 'signatoryAadhaarLast4' | 'categoryIds'>, missing: readonly DocTypeLite[], returnedLeft: number): string[] => [
  ...(app.mobileVerifiedAt === null ? ['Verify the mobile number by OTP'] : []),
  ...(app.signatoryName === null || app.signatoryAadhaarLast4 === null ? ['Authorised signatory name and Aadhaar last 4 digits'] : []),
  ...(app.categoryIds.length === 0 ? ['At least one category'] : []),
  ...missing.map((t) => `Upload: ${t.label}`),
  ...(returnedLeft > 0 ? [`Re-upload ${String(returnedLeft)} returned document(s)`] : []),
];

/** Portal tracker status (#32). */
export const trackStatus = (status: string): string => {
  switch (status) {
    case 'RETURNED':
      return 'PAUSED';
    case 'SUBMITTED':
    case 'IN_REVIEW':
    case 'APPROVING':
      return 'IN_REVIEW';
    case 'APPROVED':
    case 'REJECTED':
      return status;
    default:
      return 'DRAFT';
  }
};

export interface Stage { label: string; state: 'done' | 'current' | 'todo' | 'paused' | 'failed'; at: Date | null; note: string | null }

/** The five tracker stages: Submitted → Documents & KYC → Registry checks → Decision → Account set up. */
export const stagesOf = (
  app: Pick<ApplicationRow, 'status' | 'submittedAt' | 'kycEnteredAt' | 'identityConfirmedAt' | 'decidedAt' | 'returnedAt' | 'returnNote' | 'decisionReason' | 'updatedAt'>,
  checks: readonly Pick<RegistryRow, 'signedOffAt'>[],
): Stage[] => {
  const s = app.status;
  const submitted = app.submittedAt !== null && s !== 'DRAFT' && s !== 'ABANDONED';
  const kycDone = app.kycEnteredAt !== null && app.identityConfirmedAt !== null;
  const registryDone = checks.length > 0 && checks.every((c) => c.signedOffAt !== null);
  const signedOff = checks.reduce<Date | null>((m, c) => (c.signedOffAt !== null && (m === null || c.signedOffAt > m) ? c.signedOffAt : m), null);
  const decided = s === 'APPROVING' || s === 'APPROVED' || s === 'REJECTED';
  const stages: Stage[] = [
    { label: 'Submitted', state: submitted ? 'done' : 'current', at: submitted ? app.submittedAt : null, note: null },
    {
      label: 'Documents & KYC',
      state: !submitted ? 'todo' : s === 'RETURNED' ? 'paused' : kycDone ? 'done' : 'current',
      at: kycDone ? app.kycEnteredAt : s === 'RETURNED' ? app.returnedAt : null,
      note: s === 'RETURNED' ? app.returnNote : null,
    },
    { label: 'Registry checks', state: !submitted || !kycDone ? 'todo' : registryDone ? 'done' : 'current', at: registryDone ? signedOff : null, note: null },
    {
      label: 'Decision',
      state: s === 'REJECTED' ? 'failed' : decided ? 'done' : submitted && kycDone && registryDone ? 'current' : 'todo',
      at: decided ? app.decidedAt : null,
      note: s === 'REJECTED' ? app.decisionReason : null,
    },
    { label: 'Account set up', state: s === 'APPROVED' ? 'done' : s === 'APPROVING' ? 'current' : 'todo', at: s === 'APPROVED' ? app.updatedAt : null, note: null },
  ];
  return stages;
};

/** SoD: who typed / verified KYC or confirmed identity never decides (approve, reject, return). */
export const kycActors = (app: Pick<ApplicationRow, 'kycEnteredBy' | 'identityConfirmedBy'>): string[] =>
  [app.kycEnteredBy, app.identityConfirmedBy].filter((x): x is string => x !== null);
