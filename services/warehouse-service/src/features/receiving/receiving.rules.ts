/**
 * Pure receiving rules (D-74 W6): stages, variance derivation, inspection result, sampling,
 * debit-note money (paise integers), GS1 parsing, scorecard rating. No I/O.
 */

export const RECEIVING_STATUSES = [
  'QUEUED',
  'CHALLAN',
  'COUNTING',
  'REVIEW',
  'RECEIVED',
  'INSPECTED',
  'GRN_POSTED',
  'CANCELLED',
  'VOID',
] as const;
export type ReceivingStatus = (typeof RECEIVING_STATUSES)[number];

/** Statuses where count lines may still change (before the CN). */
export const EDITABLE: ReadonlySet<ReceivingStatus> = new Set([
  'QUEUED',
  'CHALLAN',
  'COUNTING',
  'REVIEW',
]);
export const OPEN_STATUSES: readonly ReceivingStatus[] = [
  'QUEUED',
  'CHALLAN',
  'COUNTING',
  'REVIEW',
  'RECEIVED',
  'INSPECTED',
];

export const STATUS_LABEL: Record<ReceivingStatus, string> = {
  QUEUED: 'Queued at dock',
  CHALLAN: 'Challan captured',
  COUNTING: 'Counting',
  REVIEW: 'Count review',
  RECEIVED: 'CN confirmed · awaiting QC',
  INSPECTED: 'Inspected · GRN ready',
  GRN_POSTED: 'GRN posted',
  CANCELLED: 'Cancelled',
  VOID: 'Void',
};

/** Stepper (Figma W6): challan → count → CN → inspection → GRN. */
export const STEPS = ['CHALLAN', 'COUNT', 'CN', 'INSPECTION', 'GRN'] as const;
export const stepOf = (s: ReceivingStatus): (typeof STEPS)[number] | 'DONE' | 'CLOSED' => {
  switch (s) {
    case 'QUEUED':
      return 'CHALLAN';
    case 'CHALLAN':
    case 'COUNTING':
      return 'COUNT';
    case 'REVIEW':
      return 'CN';
    case 'RECEIVED':
      return 'INSPECTION';
    case 'INSPECTED':
      return 'GRN';
    case 'GRN_POSTED':
      return 'DONE';
    default:
      return 'CLOSED';
  }
};

export type VarianceType = 'SHORT' | 'EXCESS' | 'DAMAGED' | 'UNPLANNED' | 'QUALITY';
export const VARIANCE_LABEL: Record<VarianceType, string> = {
  SHORT: 'Short received',
  EXCESS: 'Excess received',
  DAMAGED: 'Damaged on arrival',
  UNPLANNED: 'Not on PO / ASN',
  QUALITY: 'Quality hold',
};
export const RESOLUTIONS = ['ACCEPT_LOSS', 'DEBIT_NOTE', 'RETURN_TO_VENDOR'] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

export interface CountLine {
  lineNo: number;
  planned: boolean;
  expectedQty: number;
  countedQty: number;
  damagedQty: number;
}

/** Count variances of one line (quantities > 0 only). QUALITY is raised by inspection. */
export const varianceOf = (l: CountLine): { type: VarianceType; qty: number }[] => {
  const out: { type: VarianceType; qty: number }[] = [];
  if (!l.planned) {
    if (l.countedQty > 0) out.push({ type: 'UNPLANNED', qty: l.countedQty });
  } else if (l.countedQty < l.expectedQty)
    out.push({ type: 'SHORT', qty: l.expectedQty - l.countedQty });
  else if (l.countedQty > l.expectedQty)
    out.push({ type: 'EXCESS', qty: l.countedQty - l.expectedQty });
  if (l.damagedQty > 0) out.push({ type: 'DAMAGED', qty: l.damagedQty });
  return out;
};

/** Overall inspection result from the per-line decision. */
export const inspectionResult = (
  lines: readonly { acceptedQty: number; holdQty: number }[],
): 'ACCEPT' | 'PARTIAL' | 'REJECT' => {
  const held = lines.reduce((s, l) => s + l.holdQty, 0);
  const acc = lines.reduce((s, l) => s + l.acceptedQty, 0);
  if (held === 0) return 'ACCEPT';
  return acc === 0 ? 'REJECT' : 'PARTIAL';
};

/** Default lot-size → sample-size table (setting `receiving.sampling` overrides). */
export const DEFAULT_SAMPLING: readonly { upTo: number | null; sample: number }[] = [
  { upTo: 8, sample: 2 },
  { upTo: 25, sample: 3 },
  { upTo: 90, sample: 5 },
  { upTo: 280, sample: 8 },
  { upTo: 1200, sample: 13 },
  { upTo: null, sample: 20 },
];
export const sampleSize = (
  lot: number,
  table: readonly { upTo: number | null; sample: number }[] = DEFAULT_SAMPLING,
): number => {
  if (lot <= 0) return 0;
  const row = table.find((r) => r.upTo === null || lot <= r.upTo);
  return Math.min(lot, row?.sample ?? lot);
};

export const INSPECTION_CHECKS = ['PACKAGING_SEAL', 'BATCH_EXPIRY', 'QTY_VARIANCE', 'COA'] as const;
export const CHECK_LABEL: Record<(typeof INSPECTION_CHECKS)[number], string> = {
  PACKAGING_SEAL: 'Packaging & seal intact',
  BATCH_EXPIRY: 'Batch & expiry match',
  QTY_VARIANCE: 'Quantity matches count',
  COA: 'COA available',
};

// ── money (paise integers, ROUND_HALF_UP) ──

export const toPaise = (rupees: string | number): number => {
  const s = typeof rupees === 'number' ? rupees.toFixed(2) : rupees;
  const neg = s.startsWith('-');
  const [i = '0', f = ''] = (neg ? s.slice(1) : s).split('.');
  const p = Number(i) * 100 + Number((f + '00').slice(0, 2)) + (Number(f[2] ?? '0') >= 5 ? 1 : 0);
  return neg ? -p : p;
};
export const rupees = (paise: number): string => {
  const neg = paise < 0;
  const a = Math.abs(paise);
  return `${neg ? '-' : ''}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`;
};

export interface DnLineIn {
  qty: number;
  rate: string | number;
  gstRate: string | number;
}
/** amount = qty × rate; tax = round(amount × gst / 100) (half up, on paise). */
export const dnLine = (l: DnLineIn) => {
  const amount = l.qty * toPaise(l.rate);
  const bp = Math.round(Number(l.gstRate) * 100);
  const tax = Math.floor((amount * bp + 5000) / 10000);
  return { amount, tax };
};
export const dnTotals = (lines: readonly DnLineIn[]) => {
  let subtotal = 0;
  let taxTotal = 0;
  for (const l of lines) {
    const x = dnLine(l);
    subtotal += x.amount;
    taxTotal += x.tax;
  }
  return { subtotal, taxTotal, total: subtotal + taxTotal };
};

// ── codes ──

/** GS1 element string `(01)GTIN(10)batch(17)YYMMDD` (with or without brackets / FNC1). */
export const parseGs1 = (
  raw: string,
): { gtin: string; batchNo: string | null; expiry: string | null } | null => {
  const parts: Record<string, string> = {};
  if (raw.includes('(')) {
    for (const m of raw.matchAll(/\((\d{2})\)([^(]*)/g)) parts[m[1] ?? ''] = (m[2] ?? '').trim();
  } else {
    // Unbracketed: fixed-length AIs 01 / 17; variable AI 10 ends at FNC1 (GS) or the end.
    let rest = raw.replace(/^\]d2/, '');
    while (rest.length >= 2) {
      const ai = rest.slice(0, 2);
      if (ai === '01') {
        parts['01'] = rest.slice(2, 16);
        rest = rest.slice(16);
      } else if (ai === '17') {
        parts['17'] = rest.slice(2, 8);
        rest = rest.slice(8);
      } else if (ai === '10') {
        const end = rest.indexOf(String.fromCharCode(29));
        parts['10'] = end < 0 ? rest.slice(2) : rest.slice(2, end);
        rest = end < 0 ? '' : rest.slice(end + 1);
      } else break;
    }
  }
  const gtin = parts['01'];
  if (gtin === undefined || !/^\d{14}$/.test(gtin)) return null;
  const e = parts['17'];
  const expiry =
    e !== undefined && /^\d{6}$/.test(e)
      ? `20${e.slice(0, 2)}-${e.slice(2, 4)}-${
          // GS1: day 00 = last day of that month
          e.slice(4, 6) === '00'
            ? String(
                new Date(
                  Date.UTC(2000 + Number(e.slice(0, 2)), Number(e.slice(2, 4)), 0),
                ).getUTCDate(),
              )
            : e.slice(4, 6)
        }`
      : null;
  const batch = parts['10']?.trim().toUpperCase();
  return { gtin, batchNo: batch === undefined || batch === '' ? null : batch, expiry };
};

/** GTIN-14 → the forms a variant barcode may be stored in (EAN-13 / UPC-A). */
export const gtinForms = (gtin: string): string[] =>
  [...new Set([gtin, gtin.replace(/^0+/, ''), gtin.slice(1), gtin.slice(2)])].filter(
    (x) => x.length >= 8,
  );

// ── scorecard ──

export interface ScoreTargets {
  otifPct: number;
  receiptVariancePct: number;
  rejectionPct: number;
  expiryQualityPct: number;
}
export const DEFAULT_TARGETS: ScoreTargets = {
  otifPct: 95,
  receiptVariancePct: 2,
  rejectionPct: 1,
  expiryQualityPct: 90,
};

const pct = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 1000) / 10);

export interface ScoreInput {
  receivings: number;
  onTimeInFull: number;
  expected: number;
  absVariance: number;
  counted: number;
  rejected: number;
  lines: number;
  goodShelfLife: number;
}

/** Each metric scores 0–25 against its target; band A ≥ 90, B ≥ 75, C ≥ 60, else D. */
export const scorecard = (x: ScoreInput, t: ScoreTargets = DEFAULT_TARGETS) => {
  const otifPct = pct(x.onTimeInFull, x.receivings);
  const receiptVariancePct = pct(x.absVariance, x.expected);
  const rejectionPct = pct(x.rejected, x.counted);
  const expiryQualityPct = pct(x.goodShelfLife, x.lines);
  const acceptancePct = rejectionPct === null ? null : Math.round((100 - rejectionPct) * 10) / 10;
  const higher = (v: number | null, target: number) =>
    v === null ? null : Math.max(0, Math.min(25, (v / target) * 25));
  const lower = (v: number | null, target: number) =>
    v === null ? null : v <= target ? 25 : Math.max(0, 25 - (v - target) * 2.5);
  const parts = [
    higher(otifPct, t.otifPct),
    lower(receiptVariancePct, t.receiptVariancePct),
    lower(rejectionPct, t.rejectionPct),
    higher(expiryQualityPct, t.expiryQualityPct),
  ].filter((p): p is number => p !== null);
  const score =
    parts.length === 0 ? null : Math.round((parts.reduce((s, p) => s + p, 0) / parts.length) * 4);
  const band =
    score === null ? null : score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : 'D';
  return {
    otifPct,
    receiptVariancePct,
    rejectionPct,
    expiryQualityPct,
    acceptancePct,
    targets: t,
    rating: { score, band },
  };
};

/** Days of shelf life left that count as "good" at receipt. */
export const GOOD_SHELF_DAYS = 180;

// ── D-78 (Figma v5) queue stages, QC status, GRN status ──

export const STAGES = {
  YET_TO_RECEIVE: { statuses: ['QUEUED'], results: null },
  IN_PROGRESS: { statuses: ['CHALLAN', 'COUNTING', 'REVIEW'], results: null },
  PENDING_QC: { statuses: ['RECEIVED'], results: null },
  QC_PASSED: { statuses: ['INSPECTED'], results: ['ACCEPT'] },
  QC_HOLD: { statuses: ['INSPECTED'], results: ['PARTIAL', 'REJECT'] },
} as const satisfies Record<
  string,
  { statuses: readonly ReceivingStatus[]; results: readonly string[] | null }
>;
export type Stage = keyof typeof STAGES;
export const GRN_STATUSES = ['READY', 'PENDING_APPROVAL', 'BLOCKED', 'GENERATED'] as const;
export type GrnStatus = (typeof GRN_STATUSES)[number];

/** Queue stage of a receiving (null once the GRN is posted or it is closed). */
export const stageOf = (status: ReceivingStatus, inspectionResult: string | null): Stage | null => {
  if (status === 'QUEUED') return 'YET_TO_RECEIVE';
  if (status === 'CHALLAN' || status === 'COUNTING' || status === 'REVIEW') return 'IN_PROGRESS';
  if (status === 'RECEIVED') return 'PENDING_QC';
  if (status === 'INSPECTED') return inspectionResult === 'ACCEPT' ? 'QC_PASSED' : 'QC_HOLD';
  return null;
};

/** QC column: null before the count is confirmed. */
export const qcStatusOf = (
  status: ReceivingStatus,
  inspectionResult: string | null,
): 'PENDING' | 'PASSED' | 'PARTIAL' | 'FAILED' | null => {
  if (status === 'RECEIVED') return 'PENDING';
  if (status !== 'INSPECTED' && status !== 'GRN_POSTED') return null;
  return inspectionResult === 'ACCEPT'
    ? 'PASSED'
    : inspectionResult === 'REJECT'
      ? 'FAILED'
      : 'PARTIAL';
};

/** GRN column: null until inspected. `blocked` = documents or variances still open. */
export const grnStatusOf = (
  status: ReceivingStatus,
  submitted: boolean,
  blocked: boolean,
): GrnStatus | null => {
  if (status === 'GRN_POSTED') return 'GENERATED';
  if (status !== 'INSPECTED') return null;
  return submitted ? 'PENDING_APPROVAL' : blocked ? 'BLOCKED' : 'READY';
};

/** Reference standard shown beside each inspection checkpoint. */
export const CHECK_SPEC: Record<(typeof INSPECTION_CHECKS)[number], string> = {
  PACKAGING_SEAL: 'Outer packaging undamaged; seals unbroken',
  BATCH_EXPIRY: 'Batch number and expiry on the pack match the documents',
  QTY_VARIANCE: 'Counted quantity equals the challan / ASN quantity',
  COA: 'Certificate of analysis supplied for the batch',
};

/** Timeline text of a receiving audit action (D-78 N06); actions not listed are left out. */
export const TIMELINE_LABEL: Record<string, string> = {
  'receiving.created': 'Receiving started',
  'receiving.challan': 'Delivery challan captured',
  'receiving.staging': 'Staging area set',
  'receiving.counted': 'Count saved',
  'receiving.blind_submitted': 'Blind count submitted',
  'receiving.confirmed': 'Count confirmed · consignment note created',
  'receiving.inspection_saved': 'Inspection checks saved',
  'receiving.inspected': 'Quality inspection decided',
  'receiving.grn_submitted': 'GRN submitted for approval',
  'receiving.grn_rejected': 'GRN sent back',
  'receiving.grn_approved': 'GRN approved',
  'receiving.grn_posted': 'GRN generated',
  'receiving.voided': 'Receiving voided',
};
