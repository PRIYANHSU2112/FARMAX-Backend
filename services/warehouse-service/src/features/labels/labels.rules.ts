/**
 * Pure W7 label rules (D-74): hierarchy plan, parent codes, GS1 text, ZPL, scan verdicts.
 * No I/O.
 */
import { ValidationError } from '@farmx/common/errors';

export const LEVELS = ['PALLET', 'CARTON', 'CASE', 'UNIT'] as const;
export type Level = (typeof LEVELS)[number];
export type ParentLevel = Exclude<Level, 'UNIT'>;

export interface LevelInput {
  level: Level;
  /** How many of this level go in one parent of the level above (null on the top level). */
  qtyPerParent?: number | null;
}

export interface LevelPlan {
  level: Level;
  qtyPerParent: number | null;
  /** Units inside one label of this level. */
  unitsPer: number;
  /** Labels of this level for the line quantity (the last parent may be partial). */
  count: number;
}

/** Above this many labels a job runs on the queue (202 + poll), keeping writes < 200 ms. */
export const SYNC_LABEL_LIMIT = 500;
export const MAX_UNITS_PER_JOB = 50_000;
/** One print job renders at most this many labels (the client splits bigger runs). */
export const MAX_PRINT_CODES = 1000;
export const MAX_JOB_ATTEMPTS = 3;

export const LEVEL_TAG: Record<ParentLevel, string> = { PALLET: 'PL', CARTON: 'CT', CASE: 'CS' };

export const DEFAULT_LEVELS: LevelInput[] = [{ level: 'UNIT' }];

/**
 * Validate a hierarchy (top level first, UNIT last, no repeats, PALLET > CARTON > CASE) and
 * plan the label counts for `qty` units. 422 with the offending path on a bad shape.
 */
export function planLevels(levels: readonly LevelInput[] | undefined, qty: number, path = 'body.levels'): LevelPlan[] {
  const ls = levels === undefined || levels.length === 0 ? DEFAULT_LEVELS : levels;
  const bad = (message: string, i?: number) =>
    new ValidationError([{ path: i === undefined ? path : `${path}.${i}`, message }]);
  if (ls.at(-1)?.level !== 'UNIT') throw bad('the last level must be UNIT');
  for (const [i, l] of ls.entries()) {
    if (i > 0 && LEVELS.indexOf(l.level) <= LEVELS.indexOf(ls[i - 1]?.level ?? 'PALLET'))
      throw bad('levels go PALLET → CARTON → CASE → UNIT, each once', i);
    const per = l.qtyPerParent ?? null;
    if (i === 0 && per !== null) throw bad('the top level has no qtyPerParent', i);
    if (i > 0 && (per === null || !Number.isInteger(per) || per < 1 || per > 10_000))
      throw bad('qtyPerParent must be a whole number 1–10000', i);
  }
  const plan: LevelPlan[] = [];
  let unitsPer = 1;
  for (const l of [...ls].reverse()) {
    plan.unshift({ level: l.level, qtyPerParent: l.qtyPerParent ?? null, unitsPer, count: Math.ceil(qty / unitsPer) });
    unitsPer *= l.qtyPerParent ?? 1;
  }
  return plan;
}

export const countsOf = (plan: readonly LevelPlan[]): Partial<Record<Level, number>> =>
  Object.fromEntries(plan.map((p) => [p.level, p.count]));

export const labelCountOf = (plan: readonly LevelPlan[]): number => plan.reduce((s, p) => s + p.count, 0);

/** Parent code prefix of a job: "CT-LBL-2612-0007-" (code = prefix + 4-digit seq). */
export const parentPrefix = (level: ParentLevel, jobNo: string): string => `${LEVEL_TAG[level]}-${jobNo}-`;
export const parentCode = (level: ParentLevel, jobNo: string, seq: number): string =>
  `${parentPrefix(level, jobNo)}${String(seq).padStart(4, '0')}`;

/** Variant barcode → GTIN-14 (8 / 12 / 13 / 14 digits), else null. */
export const gtin14 = (barcode: string | null | undefined): string | null => {
  const b = barcode?.trim() ?? '';
  return /^\d{8}$|^\d{12,14}$/.test(b) ? b.padStart(14, '0') : null;
};

/** GS1 human-readable `(01)GTIN(10)batch(17)YYMMDD`; null without a GTIN. */
export const gs1Text = (barcode: string | null | undefined, batchNo: string | null, expiry: Date | null): string | null => {
  const g = gtin14(barcode);
  if (g === null) return null;
  const e = expiry === null ? '' : `(17)${expiry.toISOString().slice(2, 10).replace(/-/g, '')}`;
  return `(01)${g}${batchNo === null || batchNo === '' ? '' : `(10)${batchNo}`}${e}`;
};

export interface LabelFace {
  code: string;
  level: Level;
  sku: string | null;
  name: string | null;
  batchNo: string | null;
  expiry: Date | null;
  qty: number;
  uom: string | null;
  gs1: string | null;
  /** D-78 content options: batch / expiry line off; one extra line (cold tag, vendor / GRN). */
  hideBatch?: boolean;
  extra?: string | null;
}

export interface LabelContent {
  batchExpiry: boolean;
  coldTag: boolean;
  vendorGrnRef: boolean;
}

export interface PrintSettings {
  widthMm: number;
  heightMm: number;
  dpi: 203 | 300;
  defaultFormat: 'PDF' | 'ZPL';
  printers: { id: string; name: string; format: 'PDF' | 'ZPL' }[];
  defaultPrinterId: string | null;
  /** D-78 C19: what the label shows, a label size per level, and the D14 timing rule. */
  content: LabelContent;
  templates: Partial<Record<Level, { widthMm: number; heightMm: number }>>;
  /** Labels of a consignment print only after its GRN is posted (reprints are not affected). */
  printAfterGrn: boolean;
}

/** PUT body of the print settings (`content` may be partial). */
export type PrintSettingsInput = Partial<Omit<PrintSettings, 'content'>> & { content?: Partial<LabelContent> };

/** Label size of a level: its template, else the default size. */
export const sizeOf = (s: PrintSettings, level: Level) =>
  s.templates[level] ?? { widthMm: s.widthMm, heightMm: s.heightMm };

/** Stored print settings over the defaults (`content` merges key by key). */
export const printSettings = (stored: Partial<PrintSettings> | undefined): PrintSettings => ({
  ...DEFAULT_PRINT,
  ...(stored ?? {}),
  content: { ...DEFAULT_PRINT.content, ...(stored?.content ?? {}) },
});

export const DEFAULT_PRINT: PrintSettings = {
  widthMm: 50,
  heightMm: 25,
  dpi: 203,
  defaultFormat: 'PDF',
  printers: [],
  defaultPrinterId: null,
  content: { batchExpiry: true, coldTag: false, vendorGrnRef: false },
  templates: {},
  printAfterGrn: true,
};

const zplText = (s: string | null | undefined): string => (s ?? '').replace(/[\^~\\]/g, ' ').slice(0, 60);
const ymd = (d: Date | null) => (d === null ? '' : d.toISOString().slice(0, 10));

/** One ZPL label per face (QR = the code only; no PII). */
export function renderZpl(faces: readonly LabelFace[], s: PrintSettings): string {
  const dots = (mm: number) => Math.round((mm / 25.4) * s.dpi);
  return faces
    .map((f) => {
      const size = sizeOf(s, f.level);
      const w = dots(size.widthMm);
      const h = dots(size.heightMm);
      const qr = Math.max(2, Math.min(6, Math.floor(h / 60)));
      const x = Math.round(h * 0.95);
      return [
        '^XA',
        `^PW${w}^LL${h}^CI28`,
        `^FO10,10^BQN,2,${qr}^FDQA,${zplText(f.code)}^FS`,
        `^FO${x},12^A0N,22,22^FD${zplText(f.code)}^FS`,
        `^FO${x},40^A0N,18,18^FD${zplText(f.level === 'UNIT' ? f.sku : `${f.level} x${f.qty} ${f.uom ?? ''}`)}^FS`,
        f.hideBatch === true ? '' : `^FO${x},62^A0N,18,18^FDB:${zplText(f.batchNo)} E:${ymd(f.expiry)}^FS`,
        f.gs1 === null ? '' : `^FO${x},84^A0N,16,16^FD${zplText(f.gs1)}^FS`,
        f.extra == null || f.extra === '' ? '' : `^FO${x},104^A0N,16,16^FD${zplText(f.extra)}^FS`,
        '^XZ',
      ]
        .filter((l) => l !== '')
        .join('\n');
    })
    .join('\n');
}

export type ScanReason = 'NOT_FOUND' | 'WRONG_CONSIGNMENT' | 'VOIDED' | 'REPLACED' | 'BROKEN' | 'NOT_LABELLED';

/** Scan verdict for a code already looked up (`null` = unknown code). */
export function scanVerdict(
  hit: { status: string; receiptId: string | null; labelled: boolean } | null,
  expectedReceiptId: string | undefined,
): { result: 'VERIFIED' | 'INVALID'; reason: ScanReason | null } {
  if (hit === null) return { result: 'INVALID', reason: 'NOT_FOUND' };
  if (!hit.labelled) return { result: 'INVALID', reason: 'NOT_LABELLED' };
  if (hit.status === 'VOID') return { result: 'INVALID', reason: 'VOIDED' };
  if (hit.status === 'REPLACED') return { result: 'INVALID', reason: 'REPLACED' };
  if (hit.status === 'BROKEN') return { result: 'INVALID', reason: 'BROKEN' };
  if (expectedReceiptId !== undefined && hit.receiptId !== expectedReceiptId)
    return { result: 'INVALID', reason: 'WRONG_CONSIGNMENT' };
  return { result: 'VERIFIED', reason: null };
}

export const RELABEL_REASONS = ['DAMAGED', 'UNREADABLE', 'WRONG_DATA', 'OTHER'] as const;
export type RelabelReason = (typeof RELABEL_REASONS)[number];

/**
 * Parents broken by a move: a parent is intact while every unit under it shares one location
 * (warehouse | bin | status). `children` maps a label to its child labels; `locs` maps a leaf
 * parent (units point at it) to its unit locations.
 */
export function brokenParents(
  labels: readonly { code: string; parentCode: string | null; status: string }[],
  locs: ReadonlyMap<string, readonly string[]>,
): string[] {
  const children = new Map<string, string[]>();
  for (const l of labels)
    if (l.parentCode !== null) children.set(l.parentCode, [...(children.get(l.parentCode) ?? []), l.code]);
  const memo = new Map<string, Set<string>>();
  const under = (code: string): Set<string> => {
    const hit = memo.get(code);
    if (hit !== undefined) return hit;
    const out = new Set(locs.get(code) ?? []);
    for (const c of children.get(code) ?? []) for (const x of under(c)) out.add(x);
    memo.set(code, out);
    return out;
  };
  return labels.filter((l) => l.status === 'ACTIVE' && under(l.code).size > 1).map((l) => l.code);
}
