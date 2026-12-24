/** GST identifiers (pure): GSTIN format + checksum, state codes, HSN / SAC format. */
import { STATE_NAMES, gstinCheckChar } from '@farmx/common/gst';

export { STATE_NAMES, gstinCheckChar };

const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
/** Format, a known state code and the checksum. */
export const isValidGstin = (gstin: string): boolean =>
  GSTIN.test(gstin) &&
  STATE_NAMES[gstin.slice(0, 2)] !== undefined &&
  gstinCheckChar(gstin.slice(0, 14)) === gstin.charAt(14);

/** HSN (goods) / SAC (services) as printed on invoices: 4, 6 or 8 digits. */
export const isValidHsn = (code: string): boolean => /^(\d{4}|\d{6}|\d{8})$/.test(code);

/** Financial year code (April–March, IST) of an instant: 2026-11-19 → "2627". */
export const financialYear = (at: Date): string => {
  const ist = new Date(at.getTime() + 330 * 60_000);
  const year = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? year : year - 1;
  const yy = (n: number) => String(n % 100).padStart(2, '0');
  return `${yy(start)}${yy(start + 1)}`;
};

/**
 * FX/2627/0000123 — ≤ 16 characters (GST rule 46: serial, unique per financial year). A state series
 * (D-80: FX36/2627/000123) gets fewer digits.
 */
export const formatDocNo = (series: string, fy: string, seq: number): string => {
  const digits = Math.min(7, 14 - series.length - fy.length);
  const docNo = `${series}/${fy}/${String(seq).padStart(digits, '0')}`;
  if (docNo.length > 16) throw new Error(`document number ${docNo} exceeds 16 characters`);
  return docNo;
};
