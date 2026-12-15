import { createHash } from 'node:crypto';

/** D-79 P4 agreement rules (pure, unit-tested). */

export const KINDS = ['EXCLUSIVITY', 'DISTRIBUTION', 'CONSIGNMENT'] as const;
export type AgreementKind = (typeof KINDS)[number];

export interface Clause {
  clauseId: string;
  heading: string;
  text: string;
  risk: boolean;
}

export interface Rate {
  rateId: string;
  item: string;
  /** ₹, 2 decimals, as text (no float drift) */
  rate: string;
  unit: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  /** D-79 P6: the SKU this rate is for (absent on older agreements) */
  variantId?: string | null;
}

/** What a vendor ever sees (drafts and withdrawn ones are staff-only). */
export const VENDOR_VISIBLE = ['SENT', 'ACCEPTED', 'ACTIVE', 'DECLINED', 'EXPIRED', 'TERMINATED', 'SUPERSEDED'] as const;

/** The frozen content the vendor accepts. */
export interface Content {
  agreementNo: string;
  vendorId: string;
  kind: string;
  title: string;
  termStart: string;
  termEnd: string;
  renewalDate: string | null;
  clauses: readonly Clause[];
  rates: readonly Rate[];
}

/** SHA-256 of the content (fixed field order), set at SEND; the acceptance and the PDF carry it. */
export const contentHash = (c: Content): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        c.agreementNo,
        c.vendorId,
        c.kind,
        c.title,
        c.termStart,
        c.termEnd,
        c.renewalDate,
        c.clauses.map((x) => [x.clauseId, x.heading, x.text, x.risk]),
        // variantId joins the hash only when set, so agreements sent before D-79 P6 keep their hash.
        c.rates.map((x) => [x.rateId, x.item, x.rate, x.unit, x.effectiveFrom, x.effectiveTo, ...(x.variantId ? [x.variantId] : [])]),
      ]),
    )
    .digest('hex');

export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

export const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** FarmX sends new terms when an ACTIVE agreement is within 60 days of its renewal (or end) date. */
export const RENEWAL_WINDOW_DAYS = 60;

export const renewalDue = (a: { status: string; termEnd: string; renewalDate: string | null }, today: string): boolean =>
  a.status === 'ACTIVE' && daysBetween(today, a.renewalDate ?? a.termEnd) <= RENEWAL_WINDOW_DAYS;

/** The term-end reminder to send today (60, then 30 days before), or null; `last` = the band already sent. */
export const reminderDue = (termEnd: string, today: string, last: number | null): number | null => {
  const left = daysBetween(today, termEnd);
  for (const band of [30, 60]) if (left <= band && (last === null || last > band)) return band;
  return null;
};

/** Staff input → stored clauses / rates with stable ids (c1…, r1…). */
export const withIds = (
  clauses: readonly Omit<Clause, 'clauseId'>[],
  rates: readonly (Omit<Rate, 'rateId' | 'effectiveTo' | 'variantId'> & { effectiveTo?: string | null; variantId?: string | null })[],
): { clauses: Clause[]; rates: Rate[] } => ({
  clauses: clauses.map((c, i) => ({ clauseId: `c${String(i + 1)}`, heading: c.heading, text: c.text, risk: c.risk })),
  rates: rates.map((r, i) => ({
    rateId: `r${String(i + 1)}`,
    item: r.item,
    rate: Number(r.rate).toFixed(2),
    unit: r.unit,
    effectiveFrom: r.effectiveFrom,
    effectiveTo: r.effectiveTo ?? null,
    // D-79 P6: the SKU the rate is for (only such rates can be quoted).
    variantId: r.variantId ?? null,
  })),
});

/** Term and rate dates in order; null = fine, else the problem. */
export const datesProblem = (termStart: string, termEnd: string, rates: readonly Pick<Rate, 'effectiveFrom' | 'effectiveTo'>[]): string | null => {
  if (termEnd < termStart) return 'The term ends before it starts';
  for (const r of rates) if (r.effectiveTo !== null && r.effectiveTo < r.effectiveFrom) return 'A rate ends before it starts';
  return null;
};
