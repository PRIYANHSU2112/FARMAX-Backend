import { deflateRawSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { fieldState, hashOf, itemState, packOf } from '../../src/features/catalogue/catalogue.rules.js';
import { COLUMNS, mapHeader, rowsOf, templateCsv, validateRow } from '../../src/features/product-info/product-info.rules.js';
import { SheetError, readCsv, readXlsx } from '../../src/features/product-info/product-info.sheet.js';

/** Minimal XLSX (deflated zip entries) with one shared string and one inline / number cell. */
function xlsx(sheetRows: string): Buffer {
  const files: [string, string][] = [
    ['xl/workbook.xml', '<workbook><sheets><sheet name="Products" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'],
    ['xl/sharedStrings.xml', '<sst><si><t>Product name</t></si><si><r><t>Bra</t></r><r><t>nd</t></r></si><si><t>Lasota &amp; IB</t></si></sst>'],
    ['xl/worksheets/sheet1.xml', `<worksheet><sheetData>${sheetRows}</sheetData></worksheet>`],
  ];
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = deflateRawSync(Buffer.from(text));
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(text.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(text.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const CATS = [{ id: '01900000-0000-7000-8000-000000000001', name: 'Vaccines' }];

describe('product-info sheets (D-79 P5)', () => {
  it('reads CSV with quotes, doubled quotes, CRLF and BOM', () => {
    expect(readCsv(Buffer.from('﻿a,"b, c","say ""hi"""\r\n1,2,3\n'))).toEqual([
      ['a', 'b, c', 'say "hi"'],
      ['1', '2', '3'],
    ]);
    expect(() => readCsv(Buffer.from('a,"open'))).toThrow(SheetError);
  });

  it('reads the first XLSX sheet: shared (rich) strings, inline strings, numbers, gaps', () => {
    const grid = readXlsx(
      xlsx(
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
          '<row r="3"><c r="A3" t="s"><v>2</v></c><c r="C3"><v>18</v></c><c r="D3" t="inlineStr"><is><t>x &lt; y</t></is></c></row>',
      ),
    );
    expect(grid[0]).toEqual(['Product name', 'Brand']);
    expect(grid[1]).toEqual([]);
    expect(grid[2]).toEqual(['Lasota & IB', '', '18', 'x < y']);
  });

  it('refuses a file that is not a zip', () => {
    expect(() => readXlsx(Buffer.from('not a zip at all, just text'))).toThrow(SheetError);
  });
});

describe('product-info rules (D-79 P5)', () => {
  it('maps headers by key or label; price and unknown columns are ignored', () => {
    const m = mapHeader(['Product Name', 'MRP', 'brand', 'Selling price', 'GST rate %', 'Colour', 'Brand']);
    expect([...m.columns.entries()]).toEqual([
      [0, 'product_name'],
      [2, 'brand'],
      [4, 'gst_rate'],
    ]);
    expect(m.ignored).toEqual(['MRP', 'Selling price', 'Colour', 'Brand']);
  });

  it('the template example row is valid and round-trips through the CSV reader', () => {
    const parsed = rowsOf(readCsv(templateCsv()));
    if ('error' in parsed) throw new Error(parsed.error);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]?.rowNo).toBe(2);
    expect(validateRow(parsed.rows[0]?.values ?? {}, CATS)).toEqual([]);
    expect(Object.keys(parsed.rows[0]?.values ?? {})).toHaveLength(COLUMNS.length);
  });

  it('reports required, format, category and formula errors per field', () => {
    const errors = validateRow({ product_name: '=HYPERLINK("x")', brand: 'B', category: 'Feed', hsn_code: '123', gst_rate: '7', pack_size: '0' }, CATS);
    const by = new Map(errors.map((e) => [e.field, e.message]));
    expect(by.get('Product name')).toMatch(/formulas/);
    expect(by.get('Brand')).toMatch(/at least 2/);
    expect(by.get('Category')).toMatch(/approved categories/);
    expect(by.get('HSN code')).toBe('4, 6 or 8 digits');
    expect(by.get('GST rate %')).toMatch(/0, 5, 12/);
    expect(by.get('Pack size')).toMatch(/above 0/);
    expect(by.get('Storage')).toBe('required');
  });

  it('accepts the category by id or by name in any case', () => {
    const ok = { ...Object.fromEntries(COLUMNS.map((c) => [c.key, c.example])), category: 'vaccines' };
    expect(validateRow(ok, CATS)).toEqual([]);
    expect(validateRow({ ...ok, category: CATS[0]?.id ?? '' }, CATS)).toEqual([]);
  });

  it('rejects empty files, missing headers and blank-only bodies', () => {
    expect(rowsOf([])).toEqual({ error: 'The file is empty' });
    expect(rowsOf([['x', 'y'], ['1', '2']])).toHaveProperty('error');
    expect(rowsOf([['Product name'], [''], ['  ']])).toEqual({ error: 'The file has a header but no product rows' });
  });
});

describe('catalogue check rules (D-79 P5)', () => {
  it('derives the item state from open corrections, verified / waived revision', () => {
    expect(itemState('3.1', undefined, 0)).toBe('NEW');
    expect(itemState('3.1', { verifiedRev: '3.1', waivedRev: null }, 0)).toBe('VERIFIED');
    expect(itemState('3.1', { verifiedRev: '3.1', waivedRev: null }, 1)).toBe('WAITING');
    expect(itemState('3.2', { verifiedRev: '3.1', waivedRev: null }, 0)).toBe('CHANGED');
    expect(itemState('3.2', { verifiedRev: '3.1', waivedRev: '3.2' }, 0)).toBe('WAIVED');
    expect(itemState('3.2', { verifiedRev: null, waivedRev: null }, 0)).toBe('NEW');
  });

  it('marks a field CHANGED once its value differs from what the vendor verified', () => {
    expect(fieldState('18 months', undefined)).toBe('WAITING');
    expect(fieldState('18 months', hashOf('18 months'))).toBe('VERIFIED');
    expect(fieldState('24 months', hashOf('18 months'))).toBe('CHANGED');
    expect(fieldState(null, hashOf(null))).toBe('VERIFIED');
  });

  it('formats packs', () => {
    expect(packOf('1000.000', 'doses', 1)).toBe('1000 doses');
    expect(packOf('5', 'kg', 4)).toBe('5 kg × 4');
  });
});
