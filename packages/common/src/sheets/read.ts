import { inflateRawSync } from 'node:zlib';

/** Cells of the first sheet, row by row (strings, as typed). */
export type Grid = string[][];

/** Upper bound of the inflated XML read from one XLSX (zip-bomb guard). */
const MAX_XML_BYTES = 20 * 1024 * 1024;

export class SheetError extends Error {}

/** RFC 4180 CSV (quotes, doubled quotes, CRLF / LF, UTF-8 BOM). */
export function readCsv(buf: Buffer): Grid {
  const s = buf.toString('utf8').replace(/^\uFEFF/, '');
  const rows: Grid = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (quoted) throw new SheetError('A quoted value is not closed');
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** The named entries of a zip (stored or deflated; no ZIP64, no encryption). */
function unzip(buf: Buffer, wanted: (name: string) => boolean): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--)
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw new SheetError('Not an XLSX file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50)
      throw new SheetError('The XLSX file is damaged');
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (!wanted(name)) continue;
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50)
      throw new SheetError('The XLSX file is damaged');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + compressed);
    if (method === 0) out.set(name, data);
    else if (method === 8) {
      try {
        out.set(name, inflateRawSync(data, { maxOutputLength: MAX_XML_BYTES }));
      } catch {
        throw new SheetError('The XLSX file is too large or damaged');
      }
    } else throw new SheetError('The XLSX file uses an unsupported compression');
  }
  return out;
}

const unescapeXml = (s: string) =>
  s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, e: string) => {
    const k = e.toLowerCase();
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'amp') return '&';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    const code = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
/** Text of all <t> runs inside one fragment (rich text has several). */
const textOf = (xml: string) =>
  [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unescapeXml(m[1] ?? '')).join('');
/** "BC12" → 54 (0-based column). */
const columnOf = (ref: string) => {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, '').toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

/** First worksheet of an XLSX as text cells (shared, inline and number cells; formulas give their cached value). */
export function readXlsx(buf: Buffer): Grid {
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50)
    throw new SheetError('Not an XLSX file');
  const meta = unzip(
    buf,
    (n) =>
      n === 'xl/workbook.xml' || n === 'xl/_rels/workbook.xml.rels' || n === 'xl/sharedStrings.xml',
  );
  const workbook = meta.get('xl/workbook.xml')?.toString('utf8') ?? '';
  const rid = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(workbook)?.[1];
  const rels = meta.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  let target = 'worksheets/sheet1.xml';
  if (rid !== undefined)
    for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
      const tag = m[0];
      if (tag.includes(`Id="${rid}"`)) target = /Target="([^"]+)"/.exec(tag)?.[1] ?? target;
    }
  const sheetName = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
  const sheet = unzip(buf, (n) => n === sheetName)
    .get(sheetName)
    ?.toString('utf8');
  if (sheet === undefined) throw new SheetError('The XLSX file has no worksheet');
  const shared = [
    ...(meta.get('xl/sharedStrings.xml')?.toString('utf8') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g),
  ].map((m) => textOf(m[1] ?? ''));

  const rows: Grid = [];
  for (const r of sheet.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const at = /\br="(\d+)"/.exec(r[1] ?? '')?.[1];
    const index = at === undefined ? rows.length : Number(at) - 1;
    if (index > 100_000) break;
    const cells: string[] = [];
    for (const c of (r[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1] ?? '';
      const body = c[2] ?? '';
      const ref = /\br="([A-Z]+\d*)"/i.exec(attrs)?.[1];
      const col = ref === undefined ? cells.length : columnOf(ref);
      if (col > 200) continue;
      const type = /\bt="(\w+)"/.exec(attrs)?.[1];
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value: string;
      if (type === 's') value = shared[Number(v)] ?? '';
      else if (type === 'inlineStr') value = textOf(body);
      else if (type === 'b') value = v === '1' ? 'TRUE' : 'FALSE';
      else value = unescapeXml(v ?? '');
      while (cells.length < col) cells.push('');
      cells[col] = value;
    }
    while (rows.length < index) rows.push([]);
    rows[index] = cells;
  }
  return rows;
}

/** An uploaded table, whichever way it was saved: XLSX, or CSV. */
export const readSheet = (buf: Buffer): Grid =>
  buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50 ? readXlsx(buf) : readCsv(buf);
