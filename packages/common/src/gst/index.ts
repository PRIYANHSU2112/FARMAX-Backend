/**
 * GST state codes. GSTINs, tax documents and the seller config use the 2-digit GST state code
 * ("37" = Andhra Pradesh), while addresses and territories store the 2-letter state code ("AP").
 * Compare states only after converting both sides with {@link toGstStateCode}.
 */

/** 2-letter state code (ISO 3166-2:IN, plus common alternates) → 2-digit GST state code. */
const LETTER_TO_GST: Readonly<Record<string, string>> = {
  JK: '01',
  HP: '02',
  PB: '03',
  CH: '04',
  UT: '05',
  UK: '05',
  HR: '06',
  DL: '07',
  RJ: '08',
  UP: '09',
  BR: '10',
  SK: '11',
  AR: '12',
  NL: '13',
  MN: '14',
  MZ: '15',
  TR: '16',
  ML: '17',
  AS: '18',
  WB: '19',
  JH: '20',
  OR: '21',
  OD: '21',
  CT: '22',
  CG: '22',
  MP: '23',
  GJ: '24',
  DH: '26',
  DN: '26',
  DD: '26',
  MH: '27',
  KA: '29',
  GA: '30',
  LD: '31',
  KL: '32',
  TN: '33',
  PY: '34',
  AN: '35',
  TG: '36',
  TS: '36',
  AP: '37',
  LA: '38',
};

const GST_CODES = new Set(Object.values(LETTER_TO_GST));

/**
 * The 2-digit GST state code for a state given either way ("AP" or "37"); null when unknown/empty.
 */
export const toGstStateCode = (code: string | null | undefined): string | null => {
  if (code === null || code === undefined) return null;
  const c = code.trim().toUpperCase();
  if (/^\d{2}$/.test(c)) return GST_CODES.has(c) ? c : null;
  return LETTER_TO_GST[c] ?? null;
};

const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** The GSTN check character for the first 14 characters (Luhn mod-36). */
export const gstinCheckChar = (first14: string): string => {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const product = CHARS.indexOf(first14.charAt(i)) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CHARS.charAt((36 - (sum % 36)) % 36);
};

/**
 * E-way bill number a truck brings in: its own (EWB-01, 12 digits, 14 from 1 Jan 2027) or the
 * consolidated one of a truck with several (EWB-02, 10 digits, 11 from 1 Jan 2027). GSTN advisory
 * 687: the old numbers stay valid, so every length is accepted.
 */
export const INWARD_EWAY_NO = /^(\d{10,12}|\d{14})$/;
export const INWARD_EWAY_NO_TEXT =
  'must be the e-way bill number (12 or 14 digits) or the consolidated one (10 or 11 digits)';

/** D-77: format, a GST state code and the checksum (warehouse GSTINs). */
export const isValidGstin = (gstin: string): boolean =>
  GSTIN.test(gstin) &&
  GST_CODES.has(gstin.slice(0, 2)) &&
  gstinCheckChar(gstin.slice(0, 14)) === gstin.charAt(14);

/** GST unit codes (UQC) for goods sold by the pack, weight or volume, as GSTR-1 table 12 wants them. */
export const UQC_CODES = [
  'BAG',
  'BDL',
  'BOU',
  'BOX',
  'BTL',
  'BUN',
  'CAN',
  'CTN',
  'DOZ',
  'DRM',
  'GMS',
  'KGS',
  'KLR',
  'MLT',
  'MTR',
  'MTS',
  'NOS',
  'OTH',
  'PAC',
  'PCS',
  'PRS',
  'QTL',
  'ROL',
  'SET',
  'TBS',
  'TON',
  'TUB',
  'UNT',
] as const;
