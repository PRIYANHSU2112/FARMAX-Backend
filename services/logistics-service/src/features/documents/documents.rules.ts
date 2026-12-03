import type { Eligibility, SubjectType } from '../drivers/index.js';
import type { DocType, SettingValues } from '../settings/index.js';

/** What each document type needs (D-67 §3.12). Aadhaar: last 4 digits only, never the number. */
export const DOC_RULES: Record<
  DocType,
  {
    owner: SubjectType;
    number: 'required' | 'optional' | 'last4';
    expires: boolean;
    pattern: RegExp;
  }
> = {
  DRIVING_LICENCE: {
    owner: 'DRIVER',
    number: 'required',
    expires: true,
    pattern: /^[A-Z0-9-]{8,20}$/,
  },
  COLD_CHAIN_TRAINING: {
    owner: 'DRIVER',
    number: 'optional',
    expires: true,
    pattern: /^[A-Z0-9/-]{3,30}$/,
  },
  AADHAAR: { owner: 'DRIVER', number: 'last4', expires: false, pattern: /^\d{4}$/ },
  PAN: { owner: 'DRIVER', number: 'required', expires: false, pattern: /^[A-Z]{5}\d{4}[A-Z]$/ },
  VEHICLE_INSURANCE: {
    owner: 'VEHICLE',
    number: 'required',
    expires: true,
    pattern: /^[A-Z0-9/-]{4,30}$/,
  },
  VEHICLE_PERMIT: {
    owner: 'VEHICLE',
    number: 'required',
    expires: true,
    pattern: /^[A-Z0-9/-]{4,30}$/,
  },
  PUC: { owner: 'VEHICLE', number: 'required', expires: true, pattern: /^[A-Z0-9/-]{4,30}$/ },
  VEHICLE_FITNESS: {
    owner: 'VEHICLE',
    number: 'required',
    expires: true,
    pattern: /^[A-Z0-9/-]{4,30}$/,
  },
};

/** Upper-case, no spaces (numbers are typed in many forms). */
export const normaliseNumber = (raw: string): string => raw.replace(/\s+/g, '').toUpperCase();

/** Last 4 visible: `XXXXXX4521` (≤ 20 chars). Aadhaar: `XXXX XXXX 4521`. */
export const maskNumber = (docType: DocType, value: string): string =>
  docType === 'AADHAAR'
    ? `XXXX XXXX ${value}`
    : `${'X'.repeat(Math.min(Math.max(value.length - 4, 0), 16))}${value.slice(-4)}`;

const ymd = (d: Date | null) => (d === null ? null : d.toISOString().slice(0, 10));

/** The standing documents of one owner: VERIFIED and EXPIRED rows. */
export interface StandingDoc {
  docType: string;
  status: 'VERIFIED' | 'EXPIRED';
  validUntil: Date | null;
}

/**
 * Eligibility of a driver / vehicle from its standing documents (pure). A required type is OK when
 * a VERIFIED row is in date; else `<TYPE>_EXPIRED` (it was verified once) or `<TYPE>_MISSING`.
 * `eligible` needs every base document; `coldEligible` also the cold ones (+ a refrigerated body).
 * `validUntil` = the first required, valid document to expire.
 */
export function computeEligibility(
  type: SubjectType,
  docs: readonly StandingDoc[],
  rules: SettingValues['eligibility'],
  facts: { refrigerated: boolean; deleted: boolean },
  today: string,
): Eligibility {
  const dates: string[] = [];
  const check = (t: DocType, out: string[]) => {
    const rows = docs.filter((d) => d.docType === t);
    const ok = rows.find(
      (d) =>
        d.status === 'VERIFIED' && (d.validUntil === null || (ymd(d.validUntil) ?? '') >= today),
    );
    if (ok === undefined) {
      out.push(`${t}_${rows.length > 0 ? 'EXPIRED' : 'MISSING'}`);
      return;
    }
    const v = ymd(ok.validUntil);
    if (v !== null) dates.push(v);
  };
  const base: string[] = facts.deleted ? ['ACCOUNT_DELETED'] : [];
  const cold: string[] = [];
  for (const t of type === 'DRIVER' ? rules.driver : rules.vehicle) check(t, base);
  if (type === 'DRIVER') for (const t of rules.coldDriver) check(t, cold);
  else if (!facts.refrigerated) cold.push('NOT_REFRIGERATED');
  const eligible = base.length === 0;
  const until = dates.sort()[0];
  return {
    eligible,
    coldEligible: eligible && cold.length === 0,
    reasons: [...base, ...cold],
    validUntil: until === undefined ? null : new Date(`${until}T00:00:00.000Z`),
  };
}
