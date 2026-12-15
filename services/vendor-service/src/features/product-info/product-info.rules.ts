import type { Grid } from './product-info.sheet.js';

/** Upload limits (#43): one file, at most 2 MB and 2000 product rows. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_ROWS = 2000;

export interface Category {
  id: string;
  name: string;
}
interface Column {
  key: string;
  header: string;
  required: boolean;
  rule: string;
  example: string;
  check?: (v: string) => string | null;
}

const len = (min: number, max: number) => (v: string) => (v.length < min ? `at least ${String(min)} characters` : v.length > max ? `at most ${String(max)} characters` : null);
const intIn = (min: number, max: number) => (v: string) => (/^\d+$/.test(v) && Number(v) >= min && Number(v) <= max ? null : `a whole number from ${String(min)} to ${String(max)}`);
const oneOf = (values: readonly string[]) => (v: string) => (values.includes(v.toUpperCase()) ? null : `one of ${values.join(', ')}`);

/** Template columns, in order. `category` is checked against the vendor's approved categories. */
export const COLUMNS: readonly Column[] = [
  { key: 'product_name', header: 'Product name', required: true, rule: '3–160 characters', example: 'Newcastle Lasota Vaccine', check: len(3, 160) },
  { key: 'brand', header: 'Brand', required: true, rule: '2–80 characters', example: 'Avian Biotech', check: len(2, 80) },
  { key: 'category', header: 'Category', required: true, rule: 'One of your approved categories (name as in the portal)', example: 'Vaccines' },
  { key: 'generic_name', header: 'Generic name', required: false, rule: 'Up to 200 characters', example: 'Live ND vaccine (Lasota strain)', check: len(0, 200) },
  {
    key: 'pack_size',
    header: 'Pack size',
    required: true,
    rule: 'Number, up to 3 decimals',
    example: '1000',
    check: (v) => (/^\d{1,8}(\.\d{1,3})?$/.test(v) && Number(v) > 0 ? null : 'a number above 0 with up to 3 decimals'),
  },
  { key: 'pack_unit', header: 'Pack unit', required: true, rule: 'ml, l, g, kg, doses, tablets, pieces …', example: 'doses', check: (v) => (/^[A-Za-z][A-Za-z .]{0,19}$/.test(v) ? null : 'a unit word such as ml, kg or doses') },
  { key: 'units_per_pack', header: 'Units per pack', required: false, rule: 'Whole number 1–1000 (empty = 1)', example: '1', check: intIn(1, 1000) },
  { key: 'composition', header: 'Composition', required: false, rule: 'Up to 1000 characters', example: 'NDV Lasota ≥ 10^6 EID50 per dose', check: len(0, 1000) },
  { key: 'dosage_form', header: 'Dosage form', required: false, rule: 'Up to 60 characters', example: 'Freeze-dried vial', check: len(0, 60) },
  { key: 'hsn_code', header: 'HSN code', required: true, rule: '4, 6 or 8 digits', example: '30023000', check: (v) => (/^(\d{4}|\d{6}|\d{8})$/.test(v) ? null : '4, 6 or 8 digits') },
  { key: 'gst_rate', header: 'GST rate %', required: true, rule: '0, 5, 12, 18 or 28', example: '5', check: (v) => (['0', '5', '12', '18', '28'].includes(String(Number(v))) && v !== '' ? null : '0, 5, 12, 18 or 28') },
  { key: 'shelf_life_months', header: 'Shelf life (months)', required: true, rule: 'Whole number 1–120', example: '18', check: intIn(1, 120) },
  { key: 'storage', header: 'Storage', required: true, rule: 'AMBIENT, COLD_2_8 or FROZEN', example: 'COLD_2_8', check: oneOf(['AMBIENT', 'COLD_2_8', 'FROZEN']) },
  { key: 'manufacturer', header: 'Manufacturer', required: true, rule: '2–160 characters', example: 'Avian Biotech Pvt Ltd, Hyderabad', check: len(2, 160) },
  { key: 'drug_licence_no', header: 'Drug licence number', required: false, rule: 'Up to 60 characters', example: 'MFG/AP/2024/1187', check: len(0, 60) },
  {
    key: 'barcode',
    header: 'Barcode (GTIN)',
    required: false,
    rule: '8, 12, 13 or 14 digits',
    example: '8901234567890',
    check: (v) => (/^(\d{8}|\d{12,14})$/.test(v) ? null : '8, 12, 13 or 14 digits'),
  },
  { key: 'prescription_required', header: 'Prescription needed', required: false, rule: 'YES or NO (empty = NO)', example: 'NO', check: oneOf(['YES', 'NO']) },
  { key: 'description', header: 'Description', required: false, rule: 'Up to 2000 characters', example: 'For vaccination of chicks against Newcastle disease.', check: len(0, 2000) },
];
const KEYS = new Set(COLUMNS.map((c) => c.key));

/** "Pack Size (ml)" → "pack_size_ml". */
export const normalize = (h: string) =>
  h
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
const BY_HEADER = new Map(COLUMNS.flatMap((c) => [[c.key, c.key] as const, [normalize(c.header), c.key] as const]));
export interface Mapped {
  /** Column index → template key. */
  columns: Map<number, string>;
  /** Price columns (FarmX sets every price, #43), unknown and repeated columns: never read. */
  ignored: string[];
}

/** Header row → template columns. */
export function mapHeader(header: readonly string[]): Mapped {
  const columns = new Map<number, string>();
  const used = new Set<string>();
  const ignored: string[] = [];
  header.forEach((raw, i) => {
    const key = BY_HEADER.get(normalize(raw));
    if (key !== undefined && !used.has(key)) {
      columns.set(i, key);
      used.add(key);
    } else if (raw.trim() !== '') ignored.push(raw.trim().slice(0, 60));
  });
  return { columns, ignored: ignored.slice(0, 50) };
}

export interface ParsedRow {
  rowNo: number;
  values: Record<string, string>;
}

/** Grid → product rows (the first non-empty row is the header; blank rows are skipped). */
export function rowsOf(grid: Grid): { rows: ParsedRow[]; ignored: string[] } | { error: string } {
  const start = grid.findIndex((r) => r.some((c) => c.trim() !== ''));
  if (start < 0) return { error: 'The file is empty' };
  const { columns, ignored } = mapHeader(grid[start] ?? []);
  if (![...columns.values()].includes('product_name')) return { error: 'The first row must hold the template column names (Product name, Brand, …)' };
  const rows: ParsedRow[] = [];
  for (let i = start + 1; i < grid.length; i++) {
    const cells = grid[i] ?? [];
    if (!cells.some((c) => c.trim() !== '')) continue;
    if (rows.length === MAX_ROWS) return { error: `More than ${String(MAX_ROWS)} product rows: split the file` };
    const values: Record<string, string> = {};
    for (const [col, key] of columns) values[key] = (cells[col] ?? '').trim().slice(0, 2000);
    rows.push({ rowNo: i + 1, values });
  }
  if (rows.length === 0) return { error: 'The file has a header but no product rows' };
  return { rows, ignored };
}

export interface FieldError {
  field: string;
  message: string;
}

/** Only template keys survive a row fix; values are trimmed and capped. */
export const cleanValues = (values: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(values)
      .filter(([k, v]) => KEYS.has(k) && (typeof v === 'string' || typeof v === 'number'))
      .map(([k, v]) => [k, String(v).trim().slice(0, 2000)]),
  );

/** Field errors of one row (empty = GOOD). Category must be one of the vendor's approved categories. */
export function validateRow(values: Record<string, string>, categories: readonly Category[]): FieldError[] {
  const errors: FieldError[] = [];
  for (const c of COLUMNS) {
    const v = values[c.key] ?? '';
    if (v === '') {
      if (c.required) errors.push({ field: c.header, message: 'required' });
      continue;
    }
    if (/^[=+@\t\r]/.test(v)) {
      errors.push({ field: c.header, message: 'must not start with =, + or @ (no formulas)' });
      continue;
    }
    const problem = c.key === 'category' ? (categoryOf(v, categories) === null ? 'not one of your approved categories' : null) : (c.check?.(v) ?? null);
    if (problem !== null) errors.push({ field: c.header, message: problem });
  }
  return errors;
}

/** Category by id or name (case-insensitive) among the vendor's approved ones. */
export const categoryOf = (v: string, categories: readonly Category[]): Category | null =>
  categories.find((c) => c.id === v || c.name.toLowerCase() === v.trim().toLowerCase()) ?? null;

const csvCell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
/** #42 template: header + one example row (CSV opens in Excel; price columns are not part of it). */
export const templateCsv = (): Buffer => Buffer.from(`\uFEFF${COLUMNS.map((c) => csvCell(c.header)).join(',')}\r\n${COLUMNS.map((c) => csvCell(c.example)).join(',')}\r\n`, 'utf8');
